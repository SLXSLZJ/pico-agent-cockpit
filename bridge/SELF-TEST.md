# Bridge 自测证据（2026-11-11，第二版）

环境：Windows，Node.js 24.15.0，DSH 桌面版 0.2.2-rc.1（`http://127.0.0.1:10039`）。
测试实例端口：桥 `18765`（live/审批）、`18766`（事件流断开演练）；**8765 上用户正在运行的 live 桥全程未停止、未改进程、未发送任何动作**。
以下输出来自 `node test-client.js`、桥进程 stdout 和隔离探针；**未包含** cookie / secret / token 值（日志与输出扫描无命中）。原始控制台日志只留在本机 `%TEMP%`，未入库。

## 1. Demo 模式（`--mode demo`）

新增 `events` 字段（demo 无 DSH 事件流）：

```json
{"ok":true,"mode":"demo","uptime":3,"dshVersion":"mock-0.1.0","dsh":{"version":"mock-0.1.0","connected":false},"events":{"connected":false,"lastEventAt":null,"lastReadyAt":null,"reconnectAttempts":0,"maxAttempts":0,"retryDelayMs":0,"nextRetryAt":null,"exhausted":false,"lastError":"demo mode has no DSH event stream"},"degraded":false,"at":1794393119274}
```

只读快照（`node test-client.js --url ws://127.0.0.1:18766/ws?token=dev-token --watch 2500`）：

```
[test-client] hello: server=pico-space-bridge@0.1.0 protocol=1 mode=demo
[test-client] snapshot: agents=3 account=yes
[test-client]   - mock:bridge-tests | running | 为桥接协议补集成测试
[test-client]   - mock:payment-review | running | 审查支付接口异常处理
[test-client]   - mock:login-refactor | running | 重构登录流程 UI
[test-client] pong at …
[test-client] toast(warn): 为桥接协议补集成测试：需要回答
[test-client] agent.updated: mock:bridge-tests -> waiting_answer
[test-client] summary: {"trigger":"read-only","ok":true,"hello":true,"snapshotAgents":3,"account":true,"pong":true,"action":null,"errors":[]}
```

## 2. Live 只读（`--mode live --port 18765 --dsh-url http://127.0.0.1:10039`）

桥启动日志（cookie 仅内存派生，不打印）：

```
[auth] owner cookie derived offline from credentials for 127.0.0.1:10039 (cookie not logged)
[live] DSH 0.2.2-rc.1 at http://127.0.0.1:10039 (auth via credentials)
[live] session/list ok: 217 sessions (running 2), mapped 217 agents
[live] account ok: profile=yes, wallets=1
[dsh:events] $events stream ready
[live] $events stream connected: live status + approval/question forwarding enabled
[server] listening on ws://127.0.0.1:18765/ws (mode live)
```

`GET /health`（新增 `dshVersion / events / degraded`，旧 `dsh` 字段保留）：

```json
{"ok":true,"mode":"live","uptime":6,"dshVersion":"0.2.2-rc.1","dsh":{"version":"0.2.2-rc.1","connected":true},"events":{"connected":true,"lastEventAt":1794393171756,"lastReadyAt":1794393171756,"reconnectAttempts":0,"maxAttempts":50,"retryDelayMs":1000,"nextRetryAt":null,"exhausted":false,"lastError":null},"degraded":false,"at":1794393178036}
```

## 3. 审批闭环现场验证（仅隔离测试会话）

### 3.1 `session/create` 参数核对

`%TEMP%\schemas.json` 中 `session/create` 为 `PARSE_ERR`，改读 app.asar 内 `dsh-api-session-controller/lib/typert.remote-client.js` 的 `SessionCreateRequest` JSON Schema：

```json
{"type":"object","properties":{
  "workspaceId":{"type":"string"},
  "cwd":{"type":"string"},
  "sessionId":{"type":"string"},
  "agentPreset":{"type":"string"}
},"required":[]}
```

**结论：`session/create` 不支持 approval/permission 参数**；权限由会话事件 `permission/preset`、`sandbox/mode`、`approval/policy` 三个 knob 决定，默认 `workspace-write + ask`（`dsh-base/cordis.patch.yml`，`defaultPreset=workspace-write`）。新会话普通写 cwd 不会 ask，只有沙箱拒绝后的 **escalation 重试**才走 `approval/request`。

### 3.2 隔离会话与触发

- 会话 id：`session-096b68ec-6f71-47f3-9cd9-3057b04b5a90`
- cwd：`C:\Users\NewUser\AppData\Local\Temp\agent-cockpit-approval`
- preset：`standard`
- 为让“写文件”触发沙箱拒绝，先用 DSH 原生 `commands/execute`（`{agent:"session-096b68ec-…", line:"/permission read-only"}`）把该会话切到 `read-only`；返回 `{"commandId":"cmd-e91cdc0b-4","result":{"kind":"success","text":"preset read-only"}}`。
- 再经桥 `send_message` 发低危 prompt：把 `hello` 写入 cwd 的 `approval-probe.txt`，被拒绝则按工具说明用 `sandbox_permissions="workspace-write"` + justification 原样重试。

桥日志：

```
[10:33:52] [live] session/prompt accepted
[10:33:53] [server] action send_message (dsh:session-096b68ec-6f71-47f3-9cd9-3057b04b5a90) -> ok
[10:33:57] [live] pending approval for dsh:session-096b68ec-6f71-47f3-9cd9-3057b04b5a90 (1 pending)
```

### 3.3 `$events` 与 WS pending

`$events` waterfall → 桥 pending（只读探针从 snapshot 读出，非日志伪造）：

```json
{
  "agentId": "dsh:session-096b68ec-6f71-47f3-9cd9-3057b04b5a90",
  "status": "waiting_approval",
  "pending": [{
    "id": "59ad4451-04b8-4923-8bd4-213fccaeef6a",
    "kind": "approval",
    "createdAt": 1794393237345,
    "tool": "pwsh",
    "reason": "escalate sandbox to workspace-write: 按你的要求完成低危审批闭环测试：只把 hello 写入当前目录下的 approval-probe.txt，用于验证工作区写入审批链路。",
    "command": "call_00_YCuPNyxipwokKrqjxXKz1910"
  }],
  "capabilities": {"send":true,"approve":true,"cancel":true,"upload":false}
}
```

`node test-client.js --watch 15000`（桥 WS 推送 pending）：

```
[test-client] snapshot: agents=218 account=yes at=…
[test-client]   - dsh:session-096b68ec-6f71-47f3-9cd9-3057b04b5a90 | waiting_approval | Read-only permission req pending=1
[test-client] summary: {"trigger":"read-only","ok":true,...,"errors":[]}
```

### 3.4 提交 allowed-once 并核对审计

`--action approve`（取该 agent 最靠前的 approval，走 `$events/result`）：

```
[test-client] action.result ok=true data={"agentId":"dsh:session-096b68ec-6f71-47f3-9cd9-3057b04b5a90","pendingId":"59ad4451-04b8-4923-8bd4-213fccaeef6a","decision":"allowed-once"}
[live] $events/result allowed-once accepted for dsh:session-096b68ec-6f71-47f3-9cd9-3057b04b5a90
[test-client] agent.updated: … -> running
[test-client] agent.updated: … -> done out="结果：首次在 read-only 模式下写入被拒绝，随后按说明以 `sandbo…"
```

DSH 会话日志中的审批审计（`session/events`）：

```json
{"type":"approval/policy","seq":2,"data":{"policy":"ask"}}
{"type":"approval/asked","seq":75,"data":{"id":"dd3645b8-9cc2-4393-a2ca-dc5f8d6418e9","toolName":"pwsh","callId":"call_00_YCuPNyxipwokKrqjxXKz1910","reason":"escalate sandbox to workspace-write: …"}}
{"type":"approval/decided","seq":76,"data":{"id":"dd3645b8-9cc2-4393-a2ca-dc5f8d6418e9","outcome":"allowed-once"}}
```

> 注意：WS pending 的 `id` 是网关 waterfall 的 `eventId`（`$events/result` 用它），`approval/asked.id` 是审批服务内部的 request id；两者不同属正常。

审批放行后文件真实写入：

```
FullName      : C:\Users\NewUser\AppData\Local\Temp\agent-cockpit-approval\approval-probe.txt
Length        : 10
LastWriteTime : 2026/11/11 18:34:37
hello
```

`session/cancel` 收尾：

```
[test-client] action.result ok=true data={"agentId":"dsh:session-096b68ec-…","cancelled":true}
```

用户既有会话：只调用过 `session/list`、`account/getProfile|getBalance`、`permissionPresets/catalog`、本会话的 `session/state|events`；**未向任何既有会话发送 prompt/cancel/审批**。

## 4. 事件流韧性

### 4.1 假 WS 服务（不依赖 DSH）

用本地 `ws` 服务在 18767 接受连接、发 `ready` 后 120ms 关闭；`DshEventStream` 以 `maxAttempts=3, retryBaseMs=100, retryMaxMs=400` 运行：

```json
{
  "ok": true,
  "readyCount": 3,
  "connections": 3,
  "status": {"connected":false,"exhausted":true,"attempts":3,"maxAttempts":3,"retryDelayMs":400,"lastEventAt":1794393160737,"lastReadyAt":1794393160737,"lastError":"exhausted"}
}
```

日志（含退避与放弃）：

```
[dsh:events] disconnected (code 1011, test-close); reconnect 1/3 in 100ms
[dsh:events] disconnected (code 1011, test-close); reconnect 2/3 in 200ms
[dsh:events] giving up after 3 failed attempt(s) (code 1011, test-close; 3 consecutive failure(s)); /health reports events.exhausted=true, restart the bridge to retry
```

生产默认：1s 起指数退避、单次上限 30s、连续 50 次失败后 `exhausted`；连接稳定 30s 才清零失败预算。

### 4.2 DSH 不可达时 `/health` 仍可访问

桥指向 `127.0.0.1:19999`（无服务），`--events-max-attempts 2`：

```json
{"ok":true,"mode":"live","uptime":5,"dshVersion":"unknown","dsh":{"version":"unknown","connected":false},"events":{"connected":false,"lastEventAt":null,"lastReadyAt":null,"reconnectAttempts":2,"maxAttempts":2,"retryDelayMs":2000,"nextRetryAt":null,"exhausted":true,"lastError":"ECONNREFUSED"},"degraded":true,"at":1794393317901}
```

```
[dsh:events] socket error (ECONNREFUSED)
[dsh:events] disconnected (code 1006); reconnect 1/2 in 1000ms
[dsh:events] socket error (ECONNREFUSED)
[dsh:events] giving up after 2 failed attempt(s) (code 1006; 2 consecutive failure(s)); …
```

## 5. 账户 `usageToday` 语义

live snapshot 的 `account.usageToday`：

```json
{
  "inputTokens": "…", "outputTokens": "…", "cacheReadTokens": "…",
  "sessions": 11,
  "cost": null,
  "costAvailable": false,
  "approximate": true,
  "basis": "session/list tokenUsage summed for sessions with updatedAt >= local midnight; tokenUsage is per-session cumulative",
  "timezone": "Etc/GMT-8",
  "utcOffsetMinutes": 480,
  "dayStart": "2026-11-10T16:00:00.000Z"
}
```

- 本地时区（UTC+8）0 点 = `2026-11-10T16:00:00.000Z`，聚合边界正确。
- 但 `tokenUsage` 是**会话累计投影**，不是按天账本；`sessions=11` 是“今天更新过的会话”，其累计 token 会高估严格意义的“今日用量”。已用 `approximate:true` + `basis` 明示。
- `cost` 为 `null`、`costAvailable:false`，不再用 `0` 冒充已计算；demo 模式同样。

## 6. 鉴权回落与失败路径（沿用上一轮）

```
# 伪造 launch token：换 cookie 失败 → 记元数据（无 token 值）→ 回落凭据派生并正常工作
[auth] launch-token exchange failed (launch-token-rejected); falling back to credentials derivation
[auth] owner cookie derived offline from credentials for 127.0.0.1:10039 (cookie not logged)

# 凭据缺失：友好报错，退出码 1
[auth] DSH credentials not found at C:\definitely-missing\credentials.yaml (ENOENT); pass --dsh-token <launch-url-or-token> instead
```

## 7. 安全自检与清理

- 对 `bridge/src/*.js`、README、SELF-TEST 扫描：无 `dsh-auth-*` 值、无 `v1.` cookie 载荷、无 API key 字面量、无 cookie/secret 打印。
- 桥日志仅包含：鉴权方式、DSH 版本/地址、会话数量与 running 数、账户字段是否存在、动作名与 agentId、事件流状态；不包含 prompt 文本与凭据。
- 本轮 18765/18766/18767 测试实例均已关闭；8765 上用户 live 桥未触碰。
- 隔离会话 `session-096b68ec-6f71-47f3-9cd9-3057b04b5a90` 及其 `%TEMP%\agent-cockpit-approval` 目录保留作证据，可按需手动清理。
