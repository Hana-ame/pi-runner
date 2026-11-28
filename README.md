# pi-runner

零外部依赖的纯 Node.js（ESM）桥接服务，作为 `atlas-workshop` 的第 4 个常驻服务，负责连接 **Pi Coding Agent (`pi --mode rpc`)** 与 **Atlas Hybrid Canvas**，并提供严格隔离的**双权限模式**。

## 核心特性

1. **严格双权限边界**：
   - **公开有限权限模式（Public Restricted Mode）**：无管理员 Key 时仅允许调用管理员已发布到 Atlas 权威底座（`BaseBlueprint`）且声明 `piPublicEnabled: true` 的节点，并只接受节点白名单 `piAllowedInputPorts` 中的输入字段；`promptTemplate`、`model`、`provider`、`toolProfile` 全部由服务端向 Atlas 拉取，绝不信任浏览器传入的配置。每次运行在独立临时工作区以 `--no-session` 执行，跑完自动清理。
   - **完全权限模式（Full Admin Mode）**：使用 `crypto.timingSafeEqual` 校验 `X-Pi-Admin-Key`（或 `Authorization: Bearer`），支持长驻 `--session-dir` 会话、实时 SSE 事件流、多轮 `prompt`、运行中 `steer` 插话、`abort` 中断、`extension_ui_request` ↔ `ui-response` 人机审批，以及会话重置。
2. **严格 LF（`\n`）JSONL 帧解析**：严格遵循 Pi RPC 协议，按字节 `0x0A` 切分帧，避免 `node:readline` 在 `U+2028`/`U+2029` 误断行。
3. **进程沙箱与凭据剥离**：子进程强制剥离 `PI_ADMIN_KEY`、`AGENT_API_KEY`、`BLUEPRINT_SAVE_KEY`、`ELYFN_ADMIN_KEY`、`GIT_GATEWAY_ADMIN_TOKEN`、`GH_TOKEN`、`GITHUB_TOKEN` 等敏感环境变量，并将 `HOME` 隔离到任务工作区；检测到 `bwrap` 时自动启用 `--unshare-pid --die-with-parent` 沙箱。

## API 概览

| 路径 | 权限 | 说明 |
| --- | --- | --- |
| `GET /pi/health` | 公开 | 服务健康检查与活跃会话统计 |
| `POST /pi/public/:room/:nodeId/run` | 公开受限（限流） | 仅传 `{ inputs: { ... } }`，校验权威底座白名单后异步执行，返回 `202` 与 `streamUrl` |
| `GET /pi/runs/:runId/stream` | 公开 | SSE 实时事件流（支持迟到订阅回放与 `done` 终态事件） |
| `GET /pi/runs/:runId` | 公开 | 查询公开运行状态与累计输出文本 |
| `GET /pi/admin/sessions` | 完全权限 | 列出全部活跃管理员长驻会话 |
| `GET /pi/admin/:room/:nodeId/stream` | 完全权限 | 订阅管理员会话实时 SSE（含流式输出与 `extension_ui_request` 审批） |
| `GET /pi/admin/:room/:nodeId/state` | 完全权限 | 获取节点绑定的 Pi 会话状态与待审批列表 |
| `POST /pi/admin/:room/:nodeId/prompt` | 完全权限 | 懒启动/复用长驻会话并发送 `prompt` |
| `POST /pi/admin/:room/:nodeId/steer` | 完全权限 | 运行中插话引导（`steer`） |
| `POST /pi/admin/:room/:nodeId/abort` | 完全权限 | 立即中断当前生成（`abort`） |
| `POST /pi/admin/:room/:nodeId/ui-response` | 完全权限 | 回传 `extension_ui_response` 完成高危操作审批 |
| `POST /pi/admin/:room/:nodeId/reset` | 完全权限 | 关闭会话进程（传 `clearHistory: true` 可清空历史） |

## 快速启动与测试

```bash
cp .env.example .env
npm test     # 运行纯 Node 单元测试与端到端集成测试
npm start    # 默认监听 http://127.0.0.1:4000
```
