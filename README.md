# pi-runner

零外部依赖的纯 Node.js（ESM）桥接服务，负责托管与驱动宿主机 **Pi Coding Agent (`pi --mode rpc`)**，并与 **Atlas Hybrid Canvas**、**elyfn**、**git-gateway** 协同构成轻量化 Agent Harness。

## 核心特性

1. **三层解耦 UI 与严格双权限边界**：
   - **访客受限模式（Guest / Public Restricted）**：仅允许调用已发布到 Atlas 权威底座且 `piPublicEnabled: true` 的节点，强制输入端口白名单，工具集严格锁死在 `none` / `readonly`（`read,grep,find,ls`），绝不放行 `bash`/`write`，独立临时目录 `--no-session` 运行完即删。
   - **管理员高权限模式（Admin High-Privilege）**：使用 `PI_ADMIN_KEY`（与 `AGENT_API_KEY` 严格分离）+ 常量时间比对 + **验证码式渐进 IP 防爆破锁定**（连续错 4/5/6+ 次分别锁 60s / 300s / 900s）；支持无人值守停止条件（`maxTurns` / `stopRegex` / `maxDurationMs` / `autoApproveUi`）、手动注入 Atlas MCP、宿主机 `~/.pi/agent/sessions` 互通、完整 Pi RPC 控制与会话级可选 LLM API Key 覆盖。
2. **两个独立托管前端站点（零构建、服务端 0 MB 额外内存）**：
   - **单会话 Harness 控制台**（`GET /pi/ui/:room/:nodeId` / `GET /pi/session/:room/:nodeId`）：全量历史对话、Markdown/代码块渲染、思考链与工具轨迹、`prompt`/`steer`/`follow-up`/`abort`/`compact`/`fork`/`rename`/`export`/`stats`/`tree`/`model`、`#` 跨会话引用、`?afterSeq=` 断点续流。
   - **独立浏览器代码编辑器 & Diff 站点**（`GET /pi/editor/:room/:nodeId`）：L1 一键唤起本机/SSH 原生 VS Code（`vscode://`）+ L2 真 **Monaco Editor & Monaco DiffEditor**（离线自动降级），带 SHA-256 `expectedEtag` 乐观锁防覆盖（409 冲突提示）、工作区文件树、新建/删除文件与快捷命令执行。
3. **严格 LF（`\n`）JSONL 帧解析 & 多路复用 SSE**：
   - 按字节 `0x0A` 切分帧，规避 `node:readline` 对 `U+2028`/`U+2029` 的误切。
   - 提供 `GET /pi/admin/events/stream` 全局多路复用 SSE 流（含 300 条环形缓冲与 `Last-Event-ID` 断点续流），多卡片画布仅占用 1 条 HTTP 长连接。

## 路由与 API 总览

| 路径 | 权限 | 说明 |
| --- | --- | --- |
| `GET /pi/health` | 公开 | 健康检查、活跃会话数与宿主机 `pi` CLI 安装状态探测 |
| `GET /pi/ui/:room/:nodeId` | 公开壳（Key 存前端 `sessionStorage`） | 单会话独立 Harness HTML 控制台（别名 `/pi/session/:room/:nodeId`） |
| `GET /pi/editor/:room/:nodeId` | 公开壳（Key 存前端 `sessionStorage`） | 独立代码编辑器（L1 VS Code 深链 + L2 Monaco Editor & DiffEditor），支持 `?file=` 与 `?tab=diff` |
| `POST /pi/public/:room/:nodeId/run` | 访客受限（IP 限流） | 校验 Atlas 权威底座白名单后异步执行，返回 `202` 与 `streamUrl` |
| `GET /pi/runs/:runId` / `/stream` | 公开 | 查询公开运行快照或订阅 SSE 事件流（支持 `Last-Event-ID`） |
| `GET /pi/admin/sessions` | 管理员 | 列出全部活跃管理员会话 |
| `GET /pi/admin/host-sessions` | 管理员 | 枚举宿主机 `~/.pi/agent/sessions/**/*.jsonl` 原生会话 |
| `GET /pi/admin/events/stream` | 管理员 | 全局多路复用 SSE 流（支持 `Last-Event-ID` / `?afterSeq=`） |
| `GET /pi/admin/:room/:nodeId/stream` | 管理员 | 单会话实时 SSE 流（支持 `Last-Event-ID` / `?afterSeq=`） |
| `GET /pi/admin/:room/:nodeId/state` | 管理员 | 会话状态、停止条件、MCP 状态与修改文件列表 |
| `GET /pi/admin/:room/:nodeId/messages` | 管理员 | 获取完整历史对话（Pi RPC `get_messages`） |
| `POST /pi/admin/:room/:nodeId/prompt` | 管理员 | 发送 Prompt（支持 `stopCondition`、`referenceSessions`、会话级 `llmApiKey`） |
| `POST /pi/admin/:room/:nodeId/steer` / `follow-up` / `abort` | 管理员 | 运行中插话、排队续跑、立即中断 |
| `POST /pi/admin/:room/:nodeId/compact` / `fork` / `rename` / `export` / `reset` | 管理员 | 上下文压缩、分支、重命名、导出、重启/清空 |
| `GET /pi/admin/:room/:nodeId/stats` / `tree` / `models` | 管理员 | Token/费用统计、会话树、可用模型列表 |
| `POST /pi/admin/:room/:nodeId/model` | 管理员 | 切换 Provider / Model / 思考级别 |
| `POST /pi/admin/:room/:nodeId/mcp` | 管理员 | 手动注入或移除工作区 `.pi/mcp.json`（仅注入 `ATLAS_BASE_URL` 与 `AGENT_API_KEY`） |
| `GET /pi/admin/:room/:nodeId/files` / `file` / `file/base` | 管理员 | 工作区目录列表、文件读取（含 `etag` 与 `absPath`）、`git show HEAD:<path>` 基准读取 |
| `PUT /pi/admin/:room/:nodeId/file` / `POST .../file/create` / `DELETE .../file` | 管理员 | 乐观锁保存（409 冲突检测）、新建文件/目录、删除文件 |
| `GET /pi/admin/:room/:nodeId/git` / `POST .../exec` | 管理员 | 分支、状态、Worktrees、Diff 与工作区快捷命令执行 |

## 快速启动与测试

```bash
cp .env.example .env
# 零外部依赖，无需 npm install
npm test     # 运行纯 Node 单元测试与端到端集成测试
npm start    # 默认监听 http://127.0.0.1:4000
```
