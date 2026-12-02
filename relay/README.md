# deeplink Relay（deeplink-relay）

客户端和 DeepSeek 官方 API 之间的一层自建服务：**转发全部接口 + 多端会话同步 + 自带 WebUI**。

- 零第三方依赖，只用 Node 22 内置模块（含 `node:sqlite`）
- 单进程，Linux / Windows / macOS 都能跑
- HTTP 与 HTTPS 都支持（给证书就是 HTTPS）
- 一个账号可以在多台设备上登录，聊天记录按增量游标同步

## 快速开始

```bash
cd relay
node src/server.mjs
```

首次启动会自动建库并打印管理员账号（**密码只打印这一次**）：

```
deeplink Relay 0.1.0 已启动：http://0.0.0.0:8443
上游：https://api.deepseek.com（透传客户端 Key）
数据：/path/to/relay/data/relay.db

首次启动，已创建管理员：
  用户名：admin
  密码：xxxxxxxxxxx
```

浏览器打开 `http://<服务器地址>:8443/`，用上面的账号登录，先改密码。

## 配置

全部走环境变量，不写配置文件，方便容器化：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RELAY_PORT` | `8443` | 监听端口 |
| `RELAY_HOST` | `0.0.0.0` | 监听地址；只给本机反代时用 `127.0.0.1` |
| `RELAY_DATA` | `relay/data/relay.db` | SQLite 文件路径 |
| `RELAY_TLS_CERT` | 空 | 证书路径，和 KEY 同时给才启用 HTTPS |
| `RELAY_TLS_KEY` | 空 | 私钥路径 |
| `RELAY_UPSTREAM` | `https://api.deepseek.com` | 上游地址，也可以登录 WebUI 改 |
| `RELAY_UPSTREAM_KEY` | 空 | 服务端统一持有的 API Key；设置后客户端不必再填 |

## HTTPS 两种方式

**一、反代终止 TLS（推荐）**：Nginx / Caddy 转 `127.0.0.1:8443`，中继只监听本机。

```nginx
server {
  listen 443 ssl http2;
  server_name relay.example.com;
  ssl_certificate     /etc/letsencrypt/live/relay.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/relay.example.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:8443;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    # SSE 必须关缓冲，否则流式回答会一段一段蹦出来
    proxy_buffering off;
    proxy_read_timeout 3600s;
  }
}
```

**二、中继自己带证书**：

```bash
RELAY_TLS_CERT=/etc/ssl/relay.crt RELAY_TLS_KEY=/etc/ssl/relay.key node src/server.mjs
```

## 部署

### systemd

```ini
[Unit]
Description=deeplink relay
After=network-online.target

[Service]
WorkingDirectory=/opt/deeplink-relay
ExecStart=/usr/bin/node src/server.mjs
Environment=RELAY_PORT=8443
Environment=RELAY_HOST=127.0.0.1
Restart=always
User=relay

[Install]
WantedBy=multi-user.target
```

### Docker

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY relay/ ./
EXPOSE 8443
VOLUME ["/app/data"]
CMD ["node", "src/server.mjs"]
```

```bash
docker build -t deeplink-relay .
docker run -d -p 8443:8443 -v relay-data:/app/data deeplink-relay
```

### Windows

`node src\server.mjs` 即可；要开机自启就用 `nssm` 或任务计划程序包一层。

## 接口

WebUI 用 Cookie，App 用 Bearer，两条路对应同一套账号。

### App 用

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/auth/login` | `{username,password,device}` → `{token,user}` |
| GET | `/api/v1/auth/me` | 当前账号 |
| GET | `/api/v1/sync/state` | 会话数、数据量、游标 |
| GET | `/api/v1/sync/changes?since=` | 增量变更 |
| GET | `/api/v1/sync/sessions/:id` | 取一个会话 |
| PUT | `/api/v1/sync/sessions/:id` | `{baseRev,updatedAt,deleted,payload}`，版本不符返回 409 |
| POST | `/api/v1/sync/batch` | 批量推送，最多 200 条 |
| ALL | `/api/v1/proxy/*` | 转发上游，如 `/api/v1/proxy/anthropic/v1/messages` |

### 同步约定

- 每个会话有独立的 `rev`，客户端写入必须带 `baseRev`，服务端比对后自增；
- 不一致返回 `409` 和当前最新内容，由客户端决定覆盖还是另存；
- 删除是 tombstone（`deleted: true`），保证其他设备能收到删除；
- `changes` 只追加，自增 `seq` 就是同步游标，客户端记住 `cursor` 即可增量拉取。

## 安全

- 口令 `scrypt` 加盐慢哈希；令牌只存 `sha256`，库泄露也拿不到可用令牌
- 登录失败按 IP 限速（10 分钟 10 次）
- 代理只放行 `/anthropic/`、`/chat/`、`/user/`、`/models`、`/v1/`、`/beta/` 前缀，避免变成任意转发器
- Cookie：`HttpOnly` + `SameSite=Strict`，HTTPS 下自动加 `Secure`
- 请求体限 32MB（同步）/ 64MB（代理上传）

## 备份

只需要备份 `data/relay.db`（加 `-wal`、`-shm`）。停机复制或用 `sqlite3 relay.db ".backup backup.db"`。
