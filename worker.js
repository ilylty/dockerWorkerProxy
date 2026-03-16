// Cloudflare Worker: Docker Hub mirror + production.cloudflare.docker.com proxy
// - Proxies /v2/* to registry-1.docker.io
// - Proxies /token to auth.docker.io/token
// - Proxies blobs to production.cloudflare.docker.com, with Range support
// - Rewrites WWW-Authenticate Bearer realm to this worker's /token
//
// NOTE: For large blobs, streaming through Workers can hit platform limits.
// This worker attempts to support partial content (Range) to allow resume.

const UPSTREAM_REGISTRY = "https://registry-1.docker.io";
const UPSTREAM_AUTH = "https://auth.docker.io";
const UPSTREAM_BLOB_CDN = "https://production.cloudflare.docker.com";

// Docker image references must be lowercase. Even if you prefer "M/" visually,
// Docker will reject uppercase repo names. Use `m/`.
const MIRROR_PREFIXES = new Set(["m", "mirror"]);

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopByHop(headers, denyList) {
  const out = new Headers();
  for (const [k, v] of headers.entries()) {
    if (!denyList.has(k.toLowerCase())) out.set(k, v);
  }
  return out;
}

function newRequestId() {
  try {
    return crypto.randomUUID();
  } catch {
    return Math.random().toString(16).slice(2);
  }
}

function redactUrlForLog(urlObj) {
  try {
    const u = new URL(urlObj.toString());
    // Never log query for signed URLs / tokens.
    if (u.search) u.search = "";
    return u.toString();
  } catch {
    return "<bad-url>";
  }
}

function logEvent(enabled, event) {
  if (!enabled) return;
  try {
    console.log(JSON.stringify(event));
  } catch {
    console.log(String(event));
  }
}

function parseAuthBearerToken(authHeader) {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1] : null;
}

function parseBasicAuth(authHeader) {
  if (!authHeader) return null;
  const m = /^Basic\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[0] : null;
}

function safeBase64UrlDecodeToString(s) {
  // Minimal base64url decoder for JWT payload inspection.
  try {
    const pad = "=".repeat((4 - (s.length % 4)) % 4);
    const b64 = (s + pad).replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    // UTF-8 decode
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function looksLikeDockerHubJwt(token) {
  // Docker Hub tokens are typically JWTs (three dot-separated segments)
  // with claims referencing auth.docker.io / registry.docker.io.
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const payloadStr = safeBase64UrlDecodeToString(parts[1]);
  if (!payloadStr) return false;
  try {
    const payload = JSON.parse(payloadStr);
    const iss = (payload.iss || "").toString();
    const aud = payload.aud;
    const audStr = Array.isArray(aud) ? aud.join(",") : (aud || "").toString();
    if (iss.includes("auth.docker.io")) return true;
    if (audStr.includes("registry.docker.io")) return true;
  } catch {
    // If it looks like a JWT but can't parse, assume it's not ours.
  }
  return false;
}

function shouldStripAuthorizationForUpstream(upstreamHost, clientAuthHeader) {
  // When pulling docker.io images through a registry mirror, Docker will often attach
  // a Docker Hub token for ANY repository name, including our synthetic mirror/* names.
  // Forwarding that token to other registries (public.ecr.aws, ghcr, etc.) can cause
  // unexpected 400s instead of a clean 401 challenge.
  const bearer = parseAuthBearerToken(clientAuthHeader);
  if (!bearer) return false;
  const h = (upstreamHost || "").toLowerCase();
  if (h === "registry-1.docker.io" || h === "docker.io") return false;
  return looksLikeDockerHubJwt(bearer);
}

function rewriteWwwAuthenticateRealm(headers, requestOrigin) {
  const h = headers.get("www-authenticate");
  if (!h) return;

  // Typical:
  // Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="..."
  // Replace realm with this worker's /token endpoint.
  const replaced = h.replace(
    /realm="https?:\/\/auth\.docker\.io\/token"/i,
    `realm="${requestOrigin}/token"`
  );
  if (replaced !== h) headers.set("www-authenticate", replaced);
}

function rewriteWwwAuthenticateRealmForUpstream(headers, requestOrigin, upstreamHost) {
  const h = headers.get("www-authenticate");
  if (!h) return;

  // Replace any Bearer realm="..." with this worker's per-upstream token endpoint.
  // We keep other params (service/scope) intact.
  const replaced = h.replace(
    /realm="[^"]+"/i,
    `realm="${requestOrigin}/token/${upstreamHost}"`
  );
  if (replaced !== h) headers.set("www-authenticate", replaced);
}

function computeOrigin(url) {
  // For wrangler dev it is typically http://127.0.0.1:8787
  // In prod: https://<your-domain>
  return `${url.protocol}//${url.host}`;
}

function looksLikeBlobPath(pathname) {
  // Docker Registry blob download path
  // /v2/<name>/blobs/<digest>
  return pathname.includes("/blobs/");
}

function parseMirrorName(name) {
  // name is the registry "repository name" part in /v2/<name>/...
  // We support:
  // - m/<upstream-host>/<upstream-repo-path>
  // - mirror/<upstream-host>/<upstream-repo-path> (legacy)
  const parts = (name || "").split("/").filter(Boolean);
  if (parts.length < 3) return null;
  if (!MIRROR_PREFIXES.has(parts[0].toLowerCase())) return null;
  const upstreamHost = parts[1];
  const upstreamRepo = parts.slice(2).join("/");
  if (!upstreamHost || !upstreamRepo) return null;
  return { upstreamHost, upstreamRepo };
}

function usageText(origin) {
  return (
    "Docker registry mirror worker\n" +
    "\n" +
    "Usage\n" +
    "- Default: Docker Hub (docker.io) works as a registry mirror\n" +
    "- Cross-registry: use the `m/` prefix to pull from other registries\n" +
    "\n" +
    "Examples\n" +
    "- Docker Hub: docker pull redis:latest\n" +
    "- Public ECR: docker pull m/public.ecr.aws/nginx/nginx:latest\n" +
    "\n" +
    "Docker daemon config (Linux)\n" +
    "- Edit /etc/docker/daemon.json:\n" +
    `  {\n    \"registry-mirrors\": [\"${origin}\"]\n  }\n` +
    "- Restart docker: systemctl restart docker\n" +
    "\n" +
    "Notes\n" +
    "- The `m/` prefix must be lowercase; Docker rejects uppercase repo names\n" +
    "- Add ?debug=1 to any request to print JSON logs (queries are redacted)\n"
  );
}

function needsDefaultRange(requestHeaders) {
  // If client didn't ask for Range, we can force a partial response to
  // encourage resumability and avoid long-lived single downloads.
  // We keep it conservative: only for GET without Range.
  return !requestHeaders.has("range");
}

function isR2CloudflareStorageHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return h.endsWith(".r2.cloudflarestorage.com") || h.endsWith(".r2.dev");
}

function isAmazonAwsHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return h.endsWith(".amazonaws.com");
}

function isCloudfrontHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return h.endsWith(".cloudfront.net");
}

function isAllowedBlobUpstream(urlObj) {
  const origin = urlObj.origin;
  if (origin === UPSTREAM_BLOB_CDN) return true;
  if (isR2CloudflareStorageHost(urlObj.hostname)) return true;
  if (isAmazonAwsHost(urlObj.hostname)) return true;
  if (isCloudfrontHost(urlObj.hostname)) return true;
  return false;
}

async function proxyTo(_upstreamBase, clientRequest, upstreamUrl, opts) {
  const {
    forceRange,
    forceManualRedirect,
    dropRequestHeaderNames,
    extraRequestHeaders,
  } = opts || {};

  const reqHeaders = stripHopByHop(clientRequest.headers, HOP_BY_HOP_REQUEST_HEADERS);

  if (dropRequestHeaderNames && dropRequestHeaderNames.length) {
    for (const name of dropRequestHeaderNames) reqHeaders.delete(name);
  }

  if (extraRequestHeaders) {
    for (const [k, v] of Object.entries(extraRequestHeaders)) {
      if (v === null || v === undefined) reqHeaders.delete(k);
      else reqHeaders.set(k, v);
    }
  }

  // Preserve Docker auth headers etc.
  // Ensure Accept-Encoding: identity to avoid upstream gzip on binary blobs.
  // (Docker can handle gzip for manifests; for blobs, identity is safer.)
  if (!reqHeaders.has("accept-encoding")) {
    reqHeaders.set("accept-encoding", "identity");
  }

  if (forceRange && needsDefaultRange(reqHeaders) && clientRequest.method === "GET") {
    // Force a partial request. 0- means from start to end.
    // This yields 206 if upstream supports it.
    reqHeaders.set("range", "bytes=0-");
  }

  // Build upstream request init
  const init = {
    method: clientRequest.method,
    headers: reqHeaders,
    redirect: forceManualRedirect ? "manual" : "follow",
  };

  // Only pass body for methods that can have one.
  if (clientRequest.method !== "GET" && clientRequest.method !== "HEAD") {
    init.body = clientRequest.body;
  }

  const upstreamResp = await fetch(upstreamUrl.toString(), init);
  const respHeaders = stripHopByHop(upstreamResp.headers, HOP_BY_HOP_RESPONSE_HEADERS);

  return new Response(upstreamResp.body, {
    status: upstreamResp.status,
    statusText: upstreamResp.statusText,
    headers: respHeaders,
  });
}

function parseBearerChallengeParams(wwwAuthenticate) {
  if (!wwwAuthenticate) return null;
  if (!/^Bearer\s+/i.test(wwwAuthenticate.trim())) return null;
  const realm = parseBearerRealm(wwwAuthenticate);
  if (!realm) return null;
  const serviceMatch = /\bservice="([^"]+)"/i.exec(wwwAuthenticate);
  const scopeMatch = /\bscope="([^"]+)"/i.exec(wwwAuthenticate);
  return {
    realm,
    service: serviceMatch ? serviceMatch[1] : null,
    scope: scopeMatch ? scopeMatch[1] : null,
  };
}

async function fetchTokenFromRealm(challenge, basicAuthHeader, debug, reqId) {
  const realmUrl = new URL(challenge.realm);
  if (challenge.service) realmUrl.searchParams.set("service", challenge.service);
  if (challenge.scope) realmUrl.searchParams.set("scope", challenge.scope);

  const headers = new Headers();
  if (basicAuthHeader) headers.set("authorization", basicAuthHeader);

  logEvent(debug, {
    reqId,
    at: "token_fetch",
    realm: redactUrlForLog(realmUrl),
    hasBasic: Boolean(basicAuthHeader),
  });

  const resp = await fetch(realmUrl.toString(), {
    method: "GET",
    headers,
    redirect: "follow",
  });
  if (!resp.ok) {
    logEvent(debug, {
      reqId,
      at: "token_fetch_failed",
      status: resp.status,
    });
    return null;
  }
  const data = await resp.json().catch(() => null);
  const token = data && (data.token || data.access_token);
  return token || null;
}

async function proxyWithUpstreamAuth(upstreamHost, clientRequest, upstreamUrl, opts) {
  const { debug, reqId } = opts || {};

  // First attempt
  const first = await proxyTo(upstreamUrl.origin, clientRequest, upstreamUrl, opts);
  if (first.status !== 401) return first;

  const www = first.headers.get("www-authenticate");
  const challenge = parseBearerChallengeParams(www);
  if (!challenge) return first;

  const basic = parseBasicAuth(clientRequest.headers.get("authorization") || clientRequest.headers.get("Authorization"));
  const token = await fetchTokenFromRealm(challenge, basic, debug, reqId);
  if (!token) return first;

  // Retry with upstream token
  const retry = await proxyTo(upstreamUrl.origin, clientRequest, upstreamUrl, {
    ...opts,
    extraRequestHeaders: {
      ...(opts && opts.extraRequestHeaders ? opts.extraRequestHeaders : {}),
      Authorization: `Bearer ${token}`,
    },
  });
  return retry;
}

function mapBlobCdnUrl(pathnameAndSearch) {
  // We proxy blobs through production.cloudflare.docker.com.
  // Common redirect target is:
  // https://production.cloudflare.docker.com/registry-v2/docker/registry/v2/blobs/sha256/<...>/data?... 
  // If the incoming request is already that path, forward as-is.
  // Otherwise, if it's a registry /v2/*/blobs/* request, we do NOT know the
  // exact CDN path unless we follow redirect from registry. We handle that by:
  // - For /v2/*/blobs/*: first request to registry with manual redirect, then if
  //   3xx Location points to production.cloudflare.docker.com, fetch that with Range.
  return new URL(pathnameAndSearch, UPSTREAM_BLOB_CDN);
}

async function handleBlobWithRedirect(clientRequest, upstreamBlobUrl) {
  // Step 1: Ask upstream registry for the blob URL, but do not follow.
  const regResp = await proxyTo(upstreamBlobUrl.origin, clientRequest, upstreamBlobUrl, {
    forceRange: false,
    forceManualRedirect: true,
  });

  // Step 2: If registry redirects to storage/CDN, follow it ourselves while enforcing Range.
  if (regResp.status >= 300 && regResp.status < 400) {
    const loc = regResp.headers.get("location");
    if (loc) {
      const locUrl = new URL(loc, upstreamBlobUrl);
      if (locUrl.protocol === "https:" && isAllowedBlobUpstream(locUrl)) {
        return await proxyTo(locUrl.origin, clientRequest, locUrl, {
          forceRange: true,
          forceManualRedirect: false,
          dropRequestHeaderNames: [
            "authorization",
            "cookie",
            "origin",
            "referer",
          ],
        });
      }
    }
  }

  return regResp;
}

async function handleBlobWithRedirectAndAuth(clientRequest, upstreamBlobUrl, debug, reqId) {
  // Same as handleBlobWithRedirect, but will acquire upstream Bearer token if needed.
  const regResp = await proxyWithUpstreamAuth(upstreamBlobUrl.host, clientRequest, upstreamBlobUrl, {
    forceRange: false,
    forceManualRedirect: true,
    debug,
    reqId,
  });

  if (regResp.status >= 300 && regResp.status < 400) {
    const loc = regResp.headers.get("location");
    if (loc) {
      const locUrl = new URL(loc, upstreamBlobUrl);
      if (locUrl.protocol === "https:" && isAllowedBlobUpstream(locUrl)) {
        logEvent(debug, { reqId, at: "blob_redirect", to: redactUrlForLog(locUrl) });
        return await proxyTo(locUrl.origin, clientRequest, locUrl, {
          forceRange: true,
          forceManualRedirect: false,
          dropRequestHeaderNames: [
            "authorization",
            "cookie",
            "origin",
            "referer",
          ],
          debug,
          reqId,
        });
      }
    }
  }

  return regResp;
}

function parseBearerRealm(wwwAuthenticate) {
  if (!wwwAuthenticate) return null;
  const m = /\brealm="([^"]+)"/i.exec(wwwAuthenticate);
  return m ? m[1] : null;
}

async function discoverTokenRealmForHost(upstreamHost) {
  // Fetch /v2/ to receive WWW-Authenticate challenge and extract realm.
  // We use manual redirect to avoid accidental large transfers.
  const url = new URL("/v2/", `https://${upstreamHost}`);
  const resp = await fetch(url.toString(), { method: "GET", redirect: "manual" });
  const h = resp.headers.get("www-authenticate");
  const realm = parseBearerRealm(h);
  return realm;
}

function mergeSearchParams(intoUrl, fromSearchParams) {
  for (const [k, v] of fromSearchParams.entries()) {
    // Keep upstream defaults if already present, else set.
    if (!intoUrl.searchParams.has(k)) intoUrl.searchParams.set(k, v);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = computeOrigin(url);
    const reqId = newRequestId();
    const debug = (env && env.DEBUG === "1") || url.searchParams.get("debug") === "1";

    logEvent(debug, {
      reqId,
      at: "in",
      method: request.method,
      path: url.pathname,
    });

    // /token/<upstreamHost> -> upstream Bearer token service (discovered from /v2/ challenge)
    if (url.pathname.startsWith("/token/") && url.pathname.length > "/token/".length) {
      const upstreamHost = url.pathname.slice("/token/".length).split("/")[0];
      if (!upstreamHost) return new Response("Bad token route", { status: 400 });

      const realm = await discoverTokenRealmForHost(upstreamHost);
      if (!realm) {
        return new Response("Upstream has no Bearer realm", { status: 502 });
      }

      const realmUrl = new URL(realm);
      mergeSearchParams(realmUrl, url.searchParams);

      // Pass through Basic auth when provided, but strip Bearer (often a Docker Hub token).
      const headers = stripHopByHop(request.headers, HOP_BY_HOP_REQUEST_HEADERS);
      const auth = headers.get("authorization") || headers.get("Authorization");
      if (auth && !/^Basic\s+/i.test(auth)) headers.delete("authorization");
      const init = {
        method: "GET",
        headers,
        redirect: "follow",
      };
      const upstreamResp = await fetch(realmUrl.toString(), init);
      const respHeaders = stripHopByHop(upstreamResp.headers, HOP_BY_HOP_RESPONSE_HEADERS);
      return new Response(upstreamResp.body, {
        status: upstreamResp.status,
        statusText: upstreamResp.statusText,
        headers: respHeaders,
      });
    }

    // /token -> Docker auth
    if (url.pathname === "/token") {
      const upstreamUrl = new URL(url.pathname + url.search, UPSTREAM_AUTH);
      const resp = await proxyTo(UPSTREAM_AUTH, request, upstreamUrl, {
        forceRange: false,
        forceManualRedirect: false,
      });
      return resp;
    }

    // /v2 and /v2/* -> registry API, but blob downloads are special
    if (url.pathname === "/v2" || url.pathname === "/v2/") {
      const upstreamUrl = new URL(url.pathname + url.search, UPSTREAM_REGISTRY);
      const resp = await proxyTo(UPSTREAM_REGISTRY, request, upstreamUrl, {
        forceRange: false,
        forceManualRedirect: true,
      });
      // Rewrite Bearer realm to keep Docker talking to mirror.
      rewriteWwwAuthenticateRealm(resp.headers, origin);
      return resp;
    }

    if (url.pathname.startsWith("/v2/")) {
      // Detect mirror/<upstreamHost>/<upstreamRepo> routing.
      // Incoming: /v2/mirror/<upstreamHost>/<upstreamRepo>/...
      // Upstream:  /v2/<upstreamRepo>/...
      const rest = url.pathname.slice("/v2/".length);
      const name = rest.split("/")[0] ? rest.split("/")[0] : "";
      // The repo name part can contain slashes; we must parse based on known suffixes.
      // We'll extract name by splitting on /manifests/ or /blobs/ or /tags/list.
      const m = /^(.+?)\/(manifests|blobs|tags)\b/.exec(rest);
      const repoName = m ? m[1] : rest.replace(/\/+$/, "");
      const mirror = parseMirrorName(repoName);

      if (mirror) {
        const upstreamBase = `https://${mirror.upstreamHost}`;
        const upstreamPath = "/v2/" + rest.replace(repoName, mirror.upstreamRepo);
        const upstreamUrl = new URL(upstreamPath + url.search, upstreamBase);

        const incomingAuth = request.headers.get("authorization") || request.headers.get("Authorization");
        const basic = parseBasicAuth(incomingAuth);
        const shouldDropBearer = shouldStripAuthorizationForUpstream(mirror.upstreamHost, incomingAuth);
        const dropHeaders = shouldDropBearer ? ["authorization"] : [];

        logEvent(debug, {
          reqId,
          at: "mirror_route",
          upstreamHost: mirror.upstreamHost,
          upstreamUrl: redactUrlForLog(upstreamUrl),
          hasAuth: Boolean(incomingAuth),
          keepBasic: Boolean(basic),
          dropBearer: Boolean(shouldDropBearer),
        });

        if (looksLikeBlobPath(url.pathname) && (request.method === "GET" || request.method === "HEAD")) {
          // Avoid forwarding Docker Hub Bearer. We'll do upstream auth ourselves if needed.
          const h = new Headers(request.headers);
          if (shouldDropBearer && !basic) h.delete("authorization");
          const reqForUpstream = new Request(request, { headers: h });

          const resp = await handleBlobWithRedirectAndAuth(reqForUpstream, upstreamUrl, debug, reqId);
          // Do not leak upstream auth challenges to Docker; but if still 401, keep it rewritten.
          rewriteWwwAuthenticateRealmForUpstream(resp.headers, origin, mirror.upstreamHost);
          return resp;
        }

        // Normal registry calls: do upstream auth inside the worker, so Docker doesn't need
        // to understand multi-registry auth realms.
        const h = new Headers(request.headers);
        if (shouldDropBearer && !basic) h.delete("authorization");
        const reqForUpstream = new Request(request, { headers: h });

        const resp = await proxyWithUpstreamAuth(mirror.upstreamHost, reqForUpstream, upstreamUrl, {
          forceRange: false,
          forceManualRedirect: true,
          dropRequestHeaderNames: dropHeaders,
          debug,
          reqId,
        });

        // If upstream still challenges, rewrite realm for manual debugging.
        rewriteWwwAuthenticateRealmForUpstream(resp.headers, origin, mirror.upstreamHost);
        return resp;
      }

      // Docker Hub behavior (default)
      if (looksLikeBlobPath(url.pathname) && (request.method === "GET" || request.method === "HEAD")) {
        const upstreamUrl = new URL(url.pathname + url.search, UPSTREAM_REGISTRY);
        const resp = await handleBlobWithRedirect(request, upstreamUrl);
        rewriteWwwAuthenticateRealm(resp.headers, origin);
        return resp;
      }

      const upstreamUrl = new URL(url.pathname + url.search, UPSTREAM_REGISTRY);
      const resp = await proxyTo(UPSTREAM_REGISTRY, request, upstreamUrl, {
        forceRange: false,
        forceManualRedirect: true,
      });
      rewriteWwwAuthenticateRealm(resp.headers, origin);
      return resp;
    }

    // Direct proxy mode for production.cloudflare.docker.com paths (optional)
    // If client requests a CDN path through the worker, enforce Range.
    if (url.pathname.startsWith("/registry-v2/") || url.pathname.startsWith("/registry/")) {
      const cdnUrl = mapBlobCdnUrl(url.pathname + url.search);
      const resp = await proxyTo(UPSTREAM_BLOB_CDN, request, cdnUrl, {
        forceRange: true,
        forceManualRedirect: false,
        dropRequestHeaderNames: [
          "authorization",
          "cookie",
          "origin",
          "referer",
        ],
      });
      return resp;
    }

    // Default landing/help response instead of 404.
    // This is useful when visiting the worker in a browser.
    return new Response(usageText(origin), {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
      },
    });
  },
};
