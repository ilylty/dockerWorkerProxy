# Docker Registry 镜像 Worker（Cloudflare Workers）

这个 Cloudflare Worker 用来做 Docker Registry v2 代理：

- 默认作为 **Docker Hub（docker.io）镜像** 使用
- 同时支持通过 `m/` 前缀实现 **跨 Registry 拉取**（例如 ghcr / quay / public.ecr.aws 等）

## 功能说明

- 代理 `/v2/*` 下的 Registry API。
- 代理 Docker Hub 的 token 服务：`/token` -> `auth.docker.io/token`，并重写 `WWW-Authenticate` 的 `realm`，让 Docker 始终对着镜像站点走鉴权。
- 处理 blob 下载时的重定向：跟随到 `production.cloudflare.docker.com`（以及允许的存储后端），并尽量强制 `Range`，提高断点续传/恢复下载的能力。
- 跨 Registry：通过 `m/<upstream-host>/<upstream-repo>` 的形式路由。

## 使用方法

### 1）作为 Docker Hub 镜像（默认）

把 Worker 域名加入 Docker daemon 的 registry mirror：

`/etc/docker/daemon.json`

```json
{
  "registry-mirrors": ["https://YOUR_WORKER_DOMAIN"]
}
```

重启 Docker 后，正常拉取即可：

```bash
docker pull redis:latest
docker pull nginx:alpine
docker pull cloudflare/cloudflared:latest
```

### 2）跨 Registry 拉取（`m/` 前缀）

示例：

```bash
docker pull m/public.ecr.aws/nginx/nginx:latest
docker pull m/quay.io/prometheus/node-exporter:latest
```

注意：

- Docker 的镜像/仓库名必须是小写；`m/` 也必须是小写。
- 对于需要 Bearer 鉴权的上游 Registry，Worker 提供 `/token/<upstreamHost>` 作为上游 token 代理入口。

## 主要接口

- `GET /`：返回纯文本帮助说明。
- `GET /v2/`：Registry API 的 ping。
- `GET /token`：Docker Hub token 代理。
- `GET /token/<upstreamHost>`：通过访问 `https://<upstreamHost>/v2/` 解析 Bearer realm，并代理 token 请求。

## 部署

仓库里核心脚本是 `worker.js`。

一种常见的 Wrangler 配置方式：

1）创建 `wrangler.toml`（示例）：

```toml
name = "docker-mirror"
main = "worker.js"
compatibility_date = "2026-03-16"

[vars]
# DEBUG = "1"
```

2）部署：

```bash
npx wrangler deploy
```

## 说明与限制

- 通过 Workers 转发大体积 blob 可能受到平台限制；本实现尽量通过 `Range` 支持断点续传来降低风险。
- 只允许跳转到特定的 blob 上游（Cloudflare Docker blob CDN、R2、AWS、CloudFront），属于安全边界。
