# pi-runner — 12 大 Coding Agent CLI 统一网关与轻量 Harness（v1.5.0）

**pi-runner** 是一个零外部依赖的纯 Node.js（ESM，`>=18.17.0`）桥接服务，将 **12 个主流终端 Coding Agent CLI** 统一到同一套 HTTP + SSE 会话网关，提供严格的访客/管理员双权限边界与 **5 个零构建独立 Web 前端**（含多泳道时间线总览 `/pi/overview`、Monaco 代码编辑器 `/pi/editor` 与 Web 终端 `/pi/terminal`），可独立运行或与 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 协同构成完整的 Agent Harness。

## 完整路由与访问权限总览

下表按 **匿名 Client**、**带 Auth（受限访客策略 / 运行流）**、**Admin（`PI_ADMIN_KEY`）** 三档权限标出全部端点：

| 方法 | 路径 | 访问权限 | 鉴权凭据 / 限制 | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/pi/health`（别名 `/health`） | **匿名 Client** | 无 | 健康检查、活跃会话数与宿主机 12 个 Agent 安装状态探测 |
| `GET` | `/pi/ui/:room/:nodeId`（别名 `/pi/session/:room/:nodeId`） | **匿名 Client（仅 HTML 外壳）** | 无（Key 存前端 `sessionStorage`） | 单会话独立 Harness HTML 控制台 |
| `GET` | `/pi/editor/:room/:nodeId` | **匿名 Client（仅 HTML 外壳）** | 无（Key 存前端 `sessionStorage`） | 独立代码编辑器（L1 VS Code 深链 + L2 Monaco Editor & DiffEditor） |
| `GET` | `/pi/admin-ui`（别名 `/pi/backends`） | **匿名 Client（仅 HTML 外壳）** | 无（Key 存前端 `sessionStorage`） | 12 大 Agent 网关管理与协议切换页面 |
| `GET` | `/pi/overview`（别名 `/pi/timeline`、`/pi/traces`） | **匿名 Client（仅 HTML 外壳）** | 无（Key 存前端 `sessionStorage`） | 多会话总览与多泳道时间线控制台（`aligned`/`independent`、`Duration`/`Turns`/`Calls`） |
| `GET` | `/pi/terminal/:room/:nodeId` | **匿名 Client（仅 HTML 外壳）** | 无（Key 存前端 `sessionStorage`） | 独立 Web 终端透传页（配套 `protocol: "terminal"`） |
| `POST` | `/pi/public/:room/:nodeId/run` | **匿名 Client（受限沙箱）** | 校验 Atlas 权威底座白名单 + IP 限流 | 工具集锁死 `none`/`readonly`，临时目录运行完即删，返回 `202` 与 `streamUrl` |
| `GET` | `/pi/runs/:runId`、`/pi/runs/:runId/stream` | **匿名 Client（持 `runId`）** | 按随机 `runId` 访问 | 查询公开运行快照或订阅 SSE 事件流（支持 `Last-Event-ID`） |
| `GET` / `PUT` / `POST` | `/pi/admin/backends`、`/pi/admin/backends/probe` | **Admin** | `PI_ADMIN_KEY`（防爆破锁定） | 查询、持久化 12 大 Agent 协议配置或重新探知宿主机 CLI |
| `GET` | `/pi/admin/sessions`、`/pi/admin/host-sessions` | **Admin** | `PI_ADMIN_KEY` | 列出活跃管理员会话（含时间线摘要）或宿主机 `~/.pi/agent/sessions/**/*.jsonl` |
| `GET` | `/pi/admin/events/stream` | **Admin** | `PI_ADMIN_KEY` | 全局多路复用 SSE 流（300 条环形缓冲 + `Last-Event-ID` / `?afterSeq=`） |
| `POST` | `/pi/admin/run`（兼容 `/pi/admin/agy/run`） | **Admin** | `PI_ADMIN_KEY` | 统一同步直出执行接口 |
| `GET` | `/pi/admin/:room/:nodeId/{stream,state,messages,trace}` | **Admin** | `PI_ADMIN_KEY` | 单会话 SSE 流、状态、完整消息历史与多泳道执行轨迹 |
| `POST` | `/pi/admin/:room/:nodeId/{prompt,steer,follow-up,abort}` | **Admin** | `PI_ADMIN_KEY` | 发送 Prompt（支持 `backend`、`stopCondition`、`llmApiKey`）、插话、排队与中断 |
| `POST` | `/pi/admin/:room/:nodeId/{compact,fork,rename,export,reset}` | **Admin** | `PI_ADMIN_KEY` | 上下文压缩、分支、重命名、导出、重启/清空 |
| `GET` / `POST` | `/pi/admin/:room/:nodeId/{stats,tree,models,model,mcp,ui-response}` | **Admin** | `PI_ADMIN_KEY` | Token/费用统计、会话树、模型切换、注入 Atlas MCP、扩展 UI 审批 |
| `GET` / `PUT` / `POST` / `DELETE` | `/pi/admin/:room/:nodeId/{files,file,file/base,file/create,git,exec}` | **Admin** | `PI_ADMIN_KEY` | 工作区文件树、乐观锁读写（409）、Git 状态/Diff 与快捷命令 |
| `POST` | `/pi/admin/:room/:nodeId/terminal-input` | **Admin** | `PI_ADMIN_KEY` | 向 `terminal` 透传会话写入原始 stdin 按键数据 |

> 安全边界：`PI_ADMIN_KEY` 与 `PI_ATLAS_AGENT_API_KEY`（及 `/fn/*` 专用的 `PI_FN_ADMIN_KEY`、`PI_FN_EXEC_KEY`）严格分离（常量时间比对，互不回退），并内置渐进式 IP 防爆破锁定（连续错误 4/5/6+ 次分别锁 60s / 300s / 900s）。

## 支持的 12 个 Coding Agent 后端

所有后端均可在 `/pi/admin-ui` 自由切换接入协议并热持久化到 `<PI_RUNNER_DATA_DIR>/backends.json`（全部支持 `terminal` 透传模式）：

| 后端 (`backend`) | 默认 / 可选协议 | 桥接模块 | 说明 |
| --- | --- | --- | --- |
| `pi` | `rpc`（`pi --mode rpc`）、`terminal` | `rpcBridge.js` | 严格 LF JSONL、Guest/Admin 隔离、完整扩展 UI 审批 |
| `agy` | `stream-json`、`acp`、`oneshot-json`、`terminal` | `streamJsonBridge.js` / `acpBridge.js` | 常驻双向流、`--conversation` 续聊、文件改动透传 |
| `codebuddy` | `stream-json`、`terminal` | `streamJsonBridge.js` | 常驻双向流、`--resume` 续聊、`--permission-mode` |
| `qoder` | `stream-json`、`terminal` | `streamJsonBridge.js` | 常驻双向流、`--session-id` 续聊、`--permission-mode` / `--yolo` |
| `zcode` | `app-server`、`acp`、`oneshot-json`、`terminal` | `acpBridge.js` | 原生双向 NDJSON RPC、按次 `modelSelection` 动态切模型 |
| `dsh` | `acp`、`headless`、`terminal` | `acpBridge.js` | 标准 ACP JSON-RPC 2.0、权限弹窗接入 `ui-response` |
| `claude` | `stream-json`、`oneshot-json`、`acp`、`terminal` | `streamJsonBridge.js` / `acpBridge.js` | Claude Code CLI |
| `codex` | `app-server`、`oneshot-json`、`acp`、`terminal` | `acpBridge.js` | OpenAI Codex CLI |
| `muse` | `headless`、`acp`、`terminal` | `acpBridge.js` | Meta Muse Code CLI |
| `opencode` | `acp`、`oneshot-json`、`terminal` | `acpBridge.js` | OpenCode 开源 CLI |
| `cursor` | `acp`、`stream-json`、`oneshot-json`、`terminal` | `acpBridge.js` / `streamJsonBridge.js` | Cursor CLI (`agent`) |
| `kiro` | `acp`、`headless`、`terminal` | `acpBridge.js` | AWS Kiro CLI (`kiro-cli`) |

## 快速启动与测试

零外部依赖，无需 `npm install`（要求 Node.js `>=18.17.0`）：

```bash
cp .env.example .env
# 编辑 .env，设置强随机 PI_ADMIN_KEY（勿与 PI_ATLAS_AGENT_API_KEY / PI_FN_ADMIN_KEY / PI_FN_EXEC_KEY 共用）

npm test               # 运行纯 Node 单元测试与端到端集成测试
npm run test:mutation  # 运行安全与配置不变量变异校验
npm start              # 默认监听 http://127.0.0.1:4000
```

## `/fn/*` 函数执行隔离模式（`PI_FN_EXEC_MODE`）

内置函数引擎支持两种 worker 隔离方式，启动时按 `PI_FN_EXEC_MODE` 选择，非法值直接 fail-closed：

| 值 | 隔离边界 | 适用 |
| --- | --- | --- |
| `fork`（默认） | 独立 Node 子进程，隔离 `process.env` 与工作目录 | 全平台 |
| `bwrap` | bubblewrap 的 Linux 挂载 / PID / 网络命名空间沙箱 | 仅 Linux，且宿主机需装 `bwrap` |

- `bwrap` 在 Windows / macOS 上会被拒绝启动（`PI_FN_EXEC_MODE="bwrap" is only supported on Linux`），请保持 `fork`。
- `PI_FN_EXEC_MODE="bwrap"` 但宿主机找不到 `bwrap` 时同样拒绝启动，不会静默降级。
- 运行期可通过管理员接口切换：`GET /fn/manage/exec-mode` 查询，`PUT /fn/manage/exec-mode` 带 `{"mode":"bwrap"}` 切换（`PI_FN_ADMIN_KEY`）。
- `/fn/*` 鉴权严格分面且 **fail-closed**：
  - **执行面**（`/fn/catalog`、`/fn/stats`、`/fn/jobs/:id`、`POST /fn/<folder>/<fn>`）：必须携带 `Authorization: Bearer <PI_FN_EXEC_KEY>`；未配置 `PI_FN_EXEC_KEY` 时一律返回 `403`（传入 `PI_ADMIN_KEY` 或 `PI_FN_ADMIN_KEY` 均返回 `401`）。
  - **管理面**（`/fn/jobs`、`/fn/manage/list`、`/fn/manage/exec-mode`、函数源码上传/读取/删除）：必须携带 `Authorization: Bearer <PI_FN_ADMIN_KEY>`，严禁回退 `PI_ADMIN_KEY`，未配置返回 `403`。
  - 仅 `GET /fn`、`GET /fn/health` 及 `/fn/manage` HTML 外壳允许匿名访问。
- `/fn/*` worker 的 env 隔离按前缀执行：只保留 `PI_*` 白名单，`NGINX_` / `ATLAS_` / `S3_` / `GITGW_` / `SANDBOX_` 一律丢弃。

## Atlas Workshop 生态

本仓库可独立运行，也推荐在 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 中以宿主机外置模式（`host-pi-runner`）运行，配合 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)、[**elyfn**](https://github.com/Hana-ame/elyfn)、[**git-gateway**](https://github.com/Hana-ame/git-gateway) 与 [**s3proxy**](https://github.com/Hana-ame/s3proxy) 协同使用。
