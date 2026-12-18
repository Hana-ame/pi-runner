# pi-runner (`v1.5.13`)

零外部依赖的纯 Node.js（ESM，`>=18.17.0`）网关，将 **12 个主流 Coding Agent CLI** 统一封装为 HTTP + SSE 会话服务，并内置 `/fn/*` 函数执行引擎与 5 个零构建 Web 控制台（会话 `/pi/ui`、编辑器 `/pi/editor`、管理台 `/pi/admin-ui`、总览时间线 `/pi/overview`、终端 `/pi/terminal`）。

## 路由与访问权限

| 组 | 方法 / 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| 探活 / 外壳 | `GET /pi/health`（含 `no_auth` 字段）、`/pi/ui/:room/:nodeId`、`/pi/editor/...`、`/pi/admin-ui`、`/pi/overview`、`/pi/terminal/...` | 匿名（控制台自带 nonce CSP） | 健康检查、12 大 CLI 探测与 Web 控制台 HTML |
| 访客运行 | `POST /pi/public/:room/:nodeId/run`、`GET /pi/runs/:runId`、`GET /pi/runs/:runId/stream` | 受 `PI_PUBLIC_ENABLED` 与白名单约束 | 只读受限运行与 SSE 事件流 |
| Agent 管理 | `/pi/admin/backends`、`/sessions`、`/host-sessions`、`/events/stream`、`/:room/:nodeId/{prompt,steer,follow-up,abort,compact,fork,rename,export,reset,stats,tree,models,model,mcp,ui-response,files,file,git,exec,terminal-input}` | `X-Pi-Admin-Key`（`PI_NO_AUTH=true` 时跳过） | 后端切换、多路复用 SSE、会话控制与工作区操作 |
| 函数引擎 `/fn/*` | `GET /fn/health`、`/fn/manage` 外壳 | 匿名 | 存活探测与管理页 HTML |
| 函数执行面 | `GET /fn/catalog`、`/fn/stats`、`/fn/jobs/:id`、`POST /fn/<folder>/<fn>` | `Authorization: Bearer <PI_FN_EXEC_KEY>`（fail-closed） | 未配 `PI_FN_EXEC_KEY` 返回 `403`（不接受 admin key） |
| 函数管理面 | `GET /fn/jobs`、`/fn/manage/list`、`/fn/manage/exec-mode`、`PUT / DELETE` 函数源码 | `Authorization: Bearer <PI_FN_ADMIN_KEY>`（fail-closed） | 不回退 `PI_ADMIN_KEY` |

> 安全隔离：`PI_ADMIN_KEY`、`PI_ATLAS_AGENT_API_KEY`、`PI_FN_ADMIN_KEY`、`PI_FN_EXEC_KEY` 四键严格分离，并内置渐进式 IP 防爆破锁定。`/fn/*` worker 仅保留 `PI_*` 白名单环境变量（丢弃 `ATLAS_` / `S3_` / `GITGW_` / `SANDBOX_`）。

## 支持的 12 个 Coding Agent 后端

`pi`、`agy`、`codebuddy`、`qoder`、`zcode`、`dsh`、`claude`、`codex`、`muse`、`opencode`、`cursor`、`kiro`（全部支持 `terminal` 透传模式，可在 `/pi/admin-ui` 切换协议并热持久化到 `backends.json`）。

## `/fn/*` 执行模式（`PI_FN_EXEC_MODE`）

- `fork`（默认，全平台）：独立 Node 子进程隔离 `process.env` 与工作目录。
- `bwrap`（仅 Linux，需安装 `bwrap`）：bubblewrap 命名空间沙箱；环境不满足时直接 fail-closed。

## 快速开始与测试

```bash
cp .env.example .env   # 设置 PI_ADMIN_KEY 等密钥（本地免鉴权联调仅在 127.0.0.1 设 PI_NO_AUTH=true）
npm test               # 纯 Node 单元测试与集成测试
npm run test:mutation  # 安全变异校验
npm start              # 默认监听 http://127.0.0.1:4000
```

> 本地免鉴权运行 `workspace/exec`、`public` 或 `PUT /pi/admin/backends` 时，还需显式打开对应开关：`PI_ALLOW_WORKSPACE_EXEC=true`、`PI_PUBLIC_ENABLED=true`、`PI_ALLOW_HTTP_BINPATH_EDIT=true` 及 `PI_ALLOWED_WORKDIR_ROOTS`。

## 生态协同

推荐通过 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 与 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)（`:8787` 内置反代直接转发 `/pi/*` 与 `/fn/*`，无需 Nginx）、[**git-gateway**](https://github.com/Hana-ame/git-gateway)、[**s3proxy**](https://github.com/Hana-ame/s3proxy) 协同部署。历史变更见 [`changelog/`](changelog/)。
