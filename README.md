# Docker Registry Mirror Worker (Cloudflare Workers)

This Cloudflare Worker acts as a Docker Registry v2 proxy. It is primarily a **Docker Hub mirror**, and it also supports **cross-registry pulls** via a synthetic `m/` prefix.

## What it does

- Proxies Docker Registry API calls under `/v2/*`.
- Proxies Docker Hub auth under `/token` (rewrites `WWW-Authenticate` realm to keep Docker talking to the mirror).
- Handles blob downloads by following redirects to `production.cloudflare.docker.com` (and other allowed blob backends) while enforcing `Range` to support resumable pulls.
- For cross-registry pulls, uses the repository prefix `m/<upstream-host>/<upstream-repo>`.

## Usage

### 1) Docker Hub mirror (default)

Configure your Docker daemon to use this worker as a registry mirror:

`/etc/docker/daemon.json`

```json
{
  "registry-mirrors": ["https://YOUR_WORKER_DOMAIN"]
}
```

Restart Docker.

Then pull normally:

```bash
docker pull redis:latest
docker pull nginx:alpine
docker pull cloudflare/cloudflared:latest
```

### 2) Cross-registry pulls with `m/`

Use the `m/` prefix to pull from registries other than Docker Hub:

```bash
docker pull m/public.ecr.aws/nginx/nginx:latest
docker pull m/quay.io/prometheus/node-exporter:latest
```

Notes:

- Docker repository names must be lowercase. The prefix is intentionally `m/` (lowercase).
- The worker exposes a per-upstream token endpoint at `/token/<upstreamHost>` for registries that challenge with Bearer auth.

## Endpoints

- `GET /` returns a plain-text help message.
- `GET /v2/` is the Registry API "ping".
- `GET /token` proxies Docker Hub token service (`auth.docker.io/token`).
- `GET /token/<upstreamHost>` discovers the upstream Bearer realm via `https://<upstreamHost>/v2/` and proxies token requests there.

## Deploy

This repo contains a single Worker script: `worker.js`.

Using Wrangler (one possible setup):

1) Create a `wrangler.toml` (example):

```toml
name = "docker-mirror"
main = "worker.js"
compatibility_date = "2026-03-16"

[vars]
# DEBUG = "1"
```

2) Deploy:

```bash
npx wrangler deploy
```

## Caveats

- Large blobs streamed through Workers can hit platform limits; this worker tries to reduce risk by supporting `Range` and resumable downloads.
- Only certain blob redirect targets are allowed (Cloudflare Docker blob CDN, R2, AWS, CloudFront). This is a safety boundary.
