# `src/gate` — Pi Runner 权限门禁模块

本目录承载 `pi-runner` 的全部接口准入控制、多角色密钥隔离与按 IP 渐进锁定逻辑。**`src/gate/` 之外的路由与桥接代码（`adminRoutes.js`、`routes/fn.js`、`dshPluginBridge.js` 等）只包含功能逻辑，不内联鉴权、锁定或 `Retry-After` 处理。**

## 一键关闭开关

| 环境变量 | 生效值 | 行为 |
| --- | --- | --- |
| `PI_NO_AUTH` | `true` / `1` | 整块卸载门禁：`createPiGate()` 返回 Noop 实现，`requireAdmin` / `requireFnAdmin` / `requireFnExec` / `authorizeAdminRoute` 统一直通放行（仅用于 CI / 本地自测）。 |

## 导出接口（`index.js`）

`createPiGate(config, deps)` 返回统一门禁实例，内置三组相互隔离的 `AuthFailureGuard`（30 分钟归零窗口，第 4/5/6 次失败分别锁定 60/300/900s 并下发 `Retry-After`）：

- `gate.authorizeAdminRoute(req, res, { pathname, method, sendJson })`：保护 `/pi/admin/*`，区分全权限 `PI_ADMIN_KEY` 与受限 `PI_FN_TRIGGER_KEY`（后者仅允许触发/观测既有会话白名单路径）。
- `gate.requireAdmin(req, res, sendJson)`：保护 `/dsh/*` 插件管理与代理接口，仅认 `PI_ADMIN_KEY`。
- `gate.requireFnAdmin(req, res, sendJson)`：保护 `/fn` 函数上传、删除与任务列表，严格仅认 `PI_FN_ADMIN_KEY`（永不回落 `PI_ADMIN_KEY`）。
- `gate.requireFnExec(req, res, sendJson)`：保护 `/fn` 函数执行、目录与单任务查询，严格仅认 `PI_FN_EXEC_KEY`。

## 关联环境变量（全部归属本模块）

- 总开关：`PI_NO_AUTH`（默认 `false`）
- 四套独立密钥：`PI_ADMIN_KEY`、`PI_FN_ADMIN_KEY`、`PI_FN_EXEC_KEY`、`PI_FN_TRIGGER_KEY`
- 代理信任：`PI_TRUST_PROXY_HOPS`、`PI_TRUSTED_PROXIES`、`PI_TRUST_X_REAL_IP`

## 边界约束

- 本体执行安全底线（`bwrap` 沙箱、工作目录边界 `workdirGuard`、子进程环境变量白名单、远端 `redirect: 'manual'` 与 `MAX_REMOTE_HOPS` 防环、`PI_ALLOW_WORKSPACE_EXEC` 显式开关）留在本体模块，不受 `PI_NO_AUTH` 关闭。
