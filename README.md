# pi-runner — 12 大 Coding Agent CLI 统一网关与轻量 Harness（v1.2.0）

**pi-runner** 是一个零外部依赖的纯 Node.js（ESM，`>=18.17.0`）桥接服务，将 **12 个主流终端 Coding Agent CLI** 统一到同一套 HTTP + SSE 会话网关，提供严格的访客/管理员双权限边界与 **5 个零构建独立 Web 前端**，可独立运行或与 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 协同构成完整的 Agent Harness。

## 核心特性

1. **12 大 Coding Agent CLI 统一接入（4 种底层协议桥接）**：自动探知宿主机已安装的 Agent、版本与支持协议，支持按 Agent 独立切换接入协议并热持久化到 `<PI_RUNNER_DATA_DIR>/backends.json`，无需重启服务。
2. **严格的访客 / 管理员双权限边界**：
   * **访客受限模式（Guest / Public Restricted）**：仅允许调用已发布到 Atlas 权威底座且 `piPublicEnabled: true` 的节点，强制输入端口白名单，工具集严格锁定为 `none` / `readonly`（`read,grep,find,ls`，绝不放行 `bash` / `write`），并在独立临时目录 `--no-session` 运行完即删。
   * **管理员高权限模式（Admin High-Privilege）**：使用独立的 `PI_ADMIN_KEY`（与 `AGENT_API_KEY` 严格分离）+ 常量时间比对 + **渐进式 IP 防爆破锁定**（连续错误 4/5/6+ 次分别锁 60s / 300s / 900s）；支持无人值守停止条件（`maxTurns` / `stopRegex` / `maxDurationMs` / `autoApproveUi`）、手动注入 Atlas MCP、共享宿主机 `~/.pi/agent/sessions` 以及会话级可选 LLM API Key 覆盖。
3. **5 个零构建托管 Web 站点（零密钥内嵌，浏览器端 `sessionStorage` 鉴权）**：
   * **单会话 Harness 控制台**（`/pi/ui/:room/:nodeId`、`/pi/session/:room/:nodeId`）：完整对话、思考链与工具轨迹、`prompt`/`steer`/`follow-up`/`abort`/`compact`/`fork`/`rename`/`export`/`stats`/`tree`/`model`、`#` 跨会话引用与 `?afterSeq=` 断点续流。
   * **独立代码编辑器 & Diff 站点**（`/pi/editor/:room/:nodeId`）：L1 一键唤起本机/SSH VS Code（`vscode://`）+ L2 Monaco Editor & DiffEditor（离线自动降级），带 SHA-256 `expectedEtag` 乐观锁防覆盖（409 冲突提示）、文件树与快捷命令。
   * **Agent 网关管理台**（`/pi/admin-ui`、`/pi/backends`）：一键探知全部 12 个 Agent、筛选「仅看已安装」、按 Agent 切换并持久化接入协议、在线测试与活跃会话跳转。
   * **多会话总览与时间线台**（`/pi/overview`、`/pi/timeline`、`/pi/traces`）：聚合多泳道会话轨迹（`traceTracker`）与状态总览。
   * **独立 Web 终端透传页**（`/pi/terminal/:room/:nodeId`）：面向 `protocol: "terminal"` 模式，Linux/macOS 零依赖复用 Python 3 `pty` 伪终端、Windows 走原生 stdio 管道，支持 `Ctrl+C` 等原始按键写入。
4. **严格 LF（`\n`）JSONL 帧解析与全局多路复用 SSE**：按字节 `0x0A` 切分帧避免 `U+2028`/`U+2029` 误切；`GET /pi/admin/events/stream` 提供 300 条环形缓冲与 `Last-Event-ID` 断点续流，让画布上多个卡片共享 1 条 HTTP 长连接。
5. **原生 Windows 兼容**：`src/platform.js` 自动处理 Windows `.cmd` / `.bat` 全局 CLI 包装脚本与安全转义，`src/sandbox.js` 大小写不敏感匹配环境变量并放行基础系统变量，同时严格剥离所有管理密钥。

## 支持的 12 个 Coding Agent 后端

所有后端均可通过 `POST /pi/admin/:room/:nodeId/prompt` 指定 `"backend"`，并在 `/pi/admin-ui` 自由切换接入协议（全部支持 `terminal` 透传模式）：

| 后端 (`backend`) | 默认 / 可选协议 | 桥接模块 | 说明 |
| --- | --- | --- | --- |
| `pi` | `rpc`（`pi --mode rpc`）、`terminal` | `rpcBridge.js` | 严格 LF JSONL、Guest/Admin 隔离、完整扩展 UI 审批 |
| `agy` | `stream-json`、`acp`、`oneshot-json`、`terminal` | `streamJsonBridge.js` / `acpBridge.js` | 常驻双向流、`--conversation` 续聊、文件改动透传 |
| `codebuddy` | `stream-json`、`terminal` | `streamJsonBridge.js` | 常驻双向流、`--resume` 续聊、`--permission-mode` |
| `qoder` | `stream-json`、`terminal` | `streamJsonBridge.js` | 常驻双向流、`--session-id` 续聊、`--permission-mode` / `--yolo` |
| `zcode` | `app-server`、`acp`、`oneshot-json`、`terminal` | `acpBridge.js` | 原生双向 NDJSON RPC、按次 `modelSelection` 动态切模型 |
| `dsh` | `acp`、`headless`、`terminal` | `acpBridge.js` | 标准 ACP JSON-RPC 2.0、权限弹窗接入 `ui-response` |
| `claude` | `stream-json`、`oneshot-json`、`acp`（`claude-code-acp`）、`terminal` | `streamJsonBridge.js` / `acpBridge.js` | Claude Code CLI |
| `codex` | `app-server`、`oneshot-json`（`codex exec --json`）、`acp`（`codex-acp`）、`terminal` | `acpBridge.js` | OpenAI Codex CLI |
| `muse` | `headless`（`muse exec`）、`acp`（`muse-acp`）、`terminal` | `acpBridge.js` | Meta Muse Code CLI |
| `opencode` | `acp`（`opencode acp`）、`oneshot-json`（`opencode run --format json`）、`terminal` | `acpBridge.js` | OpenCode 开源 CLI |
| `cursor` | `acp`（`agent acp`）、`stream-json`、`oneshot-json`、`terminal` | `acpBridge.js` / `streamJsonBridge.js` | Cursor CLI (`agent`) |
| `kiro` | `acp`（`kiro-cli acp`）、`headless`（`kiro-cli chat --no-interactive`）、`terminal` | `acpBridge.js` | AWS Kiro CLI (`kiro-cli`) |

## 路由与 API 总览

### 公开端点与 Web 控制台外壳

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/pi/health`（别名 `/health`） | 健康检查、活跃会话数与各宿主机 Agent 安装状态 |
| `GET` | `/pi/ui/:room/:nodeId`（别名 `/pi/session/:room/:nodeId`） | 单会话独立 Harness HTML 控制台 |
| `GET` | `/pi/editor/:room/:nodeId` | 独立代码编辑器与 Diff 站点（支持 `?file=` 与 `?tab=diff`） |
| `GET` | `/pi/admin-ui`（别名 `/pi/backends`） | 12 大 Agent 网关管理与协议配置页面 |
| `GET` | `/pi/overview`（别名 `/pi/timeline`、`/pi/traces`） | 多会话总览与时间线控制台 |
| `GET` | `/pi/terminal/:room/:nodeId` | 独立 Web 终端透传页 |
| `POST` | `/pi/public/:room/:nodeId/run` | 访客受限异步执行（IP 限流 + Atlas 白名单校验），返回 `202` 与 `streamUrl` |
| `GET` | `/pi/runs/:runId`、`/pi/runs/:runId/stream` | 查询公开运行快照或订阅 SSE 事件流（支持 `Last-Event-ID`） |

### 管理员端点（需 `PI_ADMIN_KEY`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` / `PUT` / `POST` | `/pi/admin/backends`、`/pi/admin/backends/probe` | 查询、持久化协议配置或重新探知全部 Agent |
| `GET` | `/pi/admin/sessions`、`/pi/admin/host-sessions` | 列出活跃管理员会话或宿主机 `~/.pi/agent/sessions/**/*.jsonl` |
| `GET` | `/pi/admin/events/stream` | 全局多路复用 SSE 流（支持 `Last-Event-ID` / `?afterSeq=`） |
| `POST` | `/pi/admin/run`（兼容 `/pi/admin/agy/run`） | 统一同步直出执行接口 |
| `GET` | `/pi/admin/:room/:nodeId/{stream,state,messages,trace}` | 单会话 SSE 流、状态、完整消息历史与执行轨迹 |
| `POST` | `/pi/admin/:room/:nodeId/{prompt,steer,follow-up,abort}` | 发送 Prompt、运行中插话、排队续跑、立即中断 |
| `POST` | `/pi/admin/:room/:nodeId/{compact,fork,rename,export,reset}` | 上下文压缩、分支、重命名、导出、重启/清空 |
| `GET` / `POST` | `/pi/admin/:room/:nodeId/{stats,tree,models,model,mcp,ui-response}` | 统计、会话树、模型切换、手动注入 Atlas MCP、扩展 UI 审批 |
| `GET` / `PUT` / `POST` / `DELETE` | `/pi/admin/:room/:nodeId/{files,file,file/base,file/create,git,exec}` | 工作区文件浏览、乐观锁读写、Git 状态/Diff 与快捷命令 |
| `POST` | `/pi/admin/:room/:nodeId/terminal-input` | 向 `terminal` 透传会话写入原始 stdin 按键数据 |

## 快速启动与测试

零外部依赖，无需 `npm install`（要求 Node.js `>=18.17.0`）：

```bash
cp .env.example .env
# 编辑 .env，设置强随机 PI_ADMIN_KEY（勿与 AGENT_API_KEY 共用）

npm test               # 运行纯 Node 单元测试与端到端集成测试
npm run test:mutation  # 运行安全与配置不变量变异校验
npm start              # 默认监听 http://127.0.0.1:4000
```

常用核心环境变量：`PI_RUNNER_ADDR`（或 `PI_RUNNER_HOST` / `PI_RUNNER_PORT`）、`PI_ADMIN_KEY`、`ATLAS_BASE_URL`、`ATLAS_AGENT_API_KEY`、`PI_DEFAULT_BACKEND`、`PI_USE_HOST_SESSIONS`、`PI_SANDBOX_MODE`（`auto` / `bwrap` / `direct`）、`PI_ALLOWED_HOSTS`、`PI_FRAME_ANCESTORS`、`PI_MONACO_BASE_URL`、`PI_VSCODE_SSH_HOST`。

## Atlas Workshop 生态

本仓库可独立运行，也推荐在 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 中以宿主机外置模式（`host-pi-runner`）运行，配合 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)、[**elyfn**](https://github.com/Hana-ame/elyfn)、[**git-gateway**](https://github.com/Hana-ame/git-gateway) 与 [**s3proxy**](https://github.com/Hana-ame/s3proxy) 协同使用。
