# PICO Spatial Bridge — PC 桥接 daemon（Spike）

PC 侧常驻进程：把本机 DSH（DeepSeek Harness）里的 Agent 会话映射成统一 Agent 模型，
通过 WebSocket 提供给 PICO 头显 App（Spatial Bridge 协议 v0）；同时提供无需 DSH 的演示模式（3 个脚本化 mock agent）。

- Node.js ESM，无 TS 构建；依赖 `ws`、`yaml`
- 协议契约：[`docs/spatial-bridge-protocol.md`](../docs/spatial-bridge-protocol.md)
- DSH API 依据（0.2.2-rc.1 实测）：[`docs/research/dsh-bridge-internal-report.md`](../docs/research/dsh-bridge-internal-report.md)
- 默认端口 `8765`；默认只绑 `127.0.0.1`；spike 用明文 WS + 固定 dev token，**仅供本机/可信局域网开发使用**

## 1. 快速开始

```powershell
cd D:\工作区\pico-space-2026\bridge
npm install                                  # 只需一次（ws + yaml）

# 演示模式（不需要 DSH）：3 个 mock agent 每 4s 推进 running -> waiting_approval/waiting_answer -> done
node src/index.js --mode demo --host 127.0.0.1 --port 8765 --token dev-token

# 实况模式（默认 mode=live）：连本机 DSH Web（默认 http://127.0.0.1:10039）
node src/index.js --mode live --host 127.0.0.1 --port 8765 --token dev-token

# 模拟器/真机联调（经 10.0.2.2 或局域网访问；仅限开发）
node src/index.js --mode demo --host 0.0.0.0 --port 8765 --token dev-token
```

启动后打印配对信息（dev token 与 URL，**不打印** DSH cookie / secret）：

```
================ PICO Spatial Bridge ================
  mode      : live
  WS        : ws://127.0.0.1:8765/ws?token=dev-token
  health    : http://127.0.0.1:8765/health
  protocol  : 1 (Spatial Bridge v0)
  DSH       : http://127.0.0.1:10039 — connected, version 0.2.2-rc.1
  events    : connected
  host bind : 127.0.0.1
  emulator  : from the Android emulator use 10.0.2.2:8765 (or start with --host 0.0.0.0)
=====================================================
```

### CLI 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--mode live\|demo` | `live` | `live` 连 DSH；`demo` 脚本化 mock |
| `--host <ip>` | `127.0.0.1` | 绑定地址；`0.0.0.0` 供模拟器/真机联调（会打印 LAN 提示） |
| `--port <port>` | `8765` | WS + HTTP 同端口 |
| `--token <dev-token>` | `dev-token` | 头显 WS 鉴权 token（`?token=` 不匹配 → close 4401） |
| `--dsh-url <url>` | `http://127.0.0.1:10039` | DSH Web 地址 |
| `--dsh-token <token\|url>` | — | DSH 启动 token 或启动 URL；优先 `GET /?token=` 换 owner cookie，失败回落凭据派生 |
| `--credentials <path>` | `~/.dsh/.credentials.yaml` | 凭据文件路径 |
| `--poll-ms` | `10000` | live `session/list` 轮询 |
| `--account-poll-ms` | `60000` | live 账户轮询 |
| `--events-max-attempts` | `50` | `$events` 连续重连失败上限；用尽后停止重连并在 `/health` 标 `exhausted` |
| `--snapshot-ms` | `30000` | 周期性全量 snapshot（`0` = 仅连接时发） |
| `--max-agents` | `0`（全部） | snapshot 最大 agent 数；`>0` 会裁剪并可能触发移除帧 |
| `--merge-ms` | `100` | 同一 agent 事件合并窗口 |
| `--step-ms` | `4000` | demo 脚本步进 |
| `--default-cwd` | `%TEMP%\agent-cockpit-test` | `new_task` 新会话目录 |
| `--agent-preset` | `minimal` | `new_task` 会话的 agent preset |
| `--help` | — | 帮助 |

### 健康检查 `GET /health`

HTTP 服务独立于 DSH 和 `$events`：即使 DSH 掉线或事件流重连耗尽，`/health` 仍返回 200，用字段表达降级。

```json
{
  "ok": true,
  "mode": "live",
  "uptime": 6,
  "dshVersion": "0.2.2-rc.1",
  "dsh": { "version": "0.2.2-rc.1", "connected": true },
  "events": {
    "connected": true,
    "lastEventAt": 1794393171756,
    "lastReadyAt": 1794393171756,
    "reconnectAttempts": 0,
    "maxAttempts": 50,
    "retryDelayMs": 1000,
    "nextRetryAt": null,
    "exhausted": false,
    "lastError": null
  },
  "degraded": false,
  "at": 1794393178036
}
```

- `dsh.connected` = 最近一次 `session/list` 是否成功；`dshVersion` 从带 cookie 的启动 HTML 解析（失败为 `unknown`）。
- `events.connected` = `$events` 是否 ready；`lastEventAt` 是最近一帧 `$events` 的本地毫秒时间戳（可能停在 ready 时刻，不等于有业务事件）。
- 事件流断线按 1s、2s、4s… 指数退避重连，**单次等待上限 30s**；连续失败达到 `maxAttempts` 后停止重连并置 `events.exhausted=true`（重启桥可重试）。连接稳定 30s 后才清零失败预算，避免抖动网关把预算刷掉。
- `degraded` 为 `true` 表示 live 模式下 session/list 或 events 至少一项未连通；`ok` 只表示 HTTP 进程可服务。

## 2. 自测

```powershell
# 终端 A：启动被测桥（演示模式；测试用 18766 避免与 8765 冲突）
node src/index.js --mode demo --host 127.0.0.1 --port 18766 --token dev-token

# 终端 B：读快照 + 全部动作回执
node test-client.js --url "ws://127.0.0.1:18766/ws?token=dev-token"
node test-client.js --url "ws://127.0.0.1:18766/ws?token=dev-token" --action approve --agent mock:login-refactor --watch 1200
node test-client.js --url "ws://127.0.0.1:18766/ws?token=dev-token" --action answer --agent mock:bridge-tests --payload-file payload.json
node test-client.js --url "ws://127.0.0.1:18766/ws?token=dev-token" --action new_task --payload-file payload.json
```

`test-client.js` 退出码 0 = 收到 hello + snapshot +（如指定）action.result 且无错误；输出含脱敏摘要。
`--payload-file` 用于传 JSON，避开 PowerShell/命令行的引号转义问题（`--payload '<json>'` 也可）。

实况只读自测：

```powershell
node src/index.js --mode live --host 127.0.0.1 --port 18765 --token dev-token --dsh-url http://127.0.0.1:10039
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token"
(Invoke-WebRequest -Uri http://127.0.0.1:18765/health -UseBasicParsing).Content
```

实况写操作（**只对自建测试会话**）：

```powershell
# 建会话（%TEMP%\agent-cockpit-test + minimal preset）并发一句
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --action new_task --payload-file newtask.json --watch 12000
# 拿 action.result.data.agentId 继续发消息 / 取消
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --action send_message --agent "dsh:<sessionId>" --payload-file msg.json
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --action cancel --agent "dsh:<sessionId>"
```

审批闭环现场验证（**隔离会话；默认新会话是 workspace-write + ask，普通写 cwd 不会 ask**）：

```powershell
# 终端 A：standard preset + 独立 cwd
New-Item -ItemType Directory -Force "$env:TEMP\agent-cockpit-approval" | Out-Null
node src/index.js --mode live --host 127.0.0.1 --port 18765 --token dev-token `
  --default-cwd "$env:TEMP\agent-cockpit-approval" --agent-preset standard --poll-ms 3000

# 终端 B：建会话；拿 action.result.data.agentId
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --action new_task `
  --payload-file newtask-approval.json --watch 15000
```

要让“普通文件写入”触发审批，先把该隔离会话切到 `read-only`。桥**不暴露**任意 slash 命令；本轮用 DSH 原生 `commands/execute`（`{agent:<sessionId>, line:"/permission read-only"}`）直接切，随后用桥发写文件 prompt：

```powershell
# 1) 桥收到 approval/request 后，只读快照应出现 waiting_approval pending=1
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --watch 15000
# 2) 审批 allowed-once（不传 pendingId 时取该 agent 最靠前的 approval）
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --action approve `
  --agent "dsh:<sessionId>" --watch 15000
# 3) 收尾
node test-client.js --url "ws://127.0.0.1:18765/ws?token=dev-token" --action cancel `
  --agent "dsh:<sessionId>"
```

不用 `read-only` 时，也可以让 agent 写会话 cwd 之外的 `%TEMP%` 子目录，由沙箱拒绝后按工具说明 `sandbox_permissions="workspace-write"` 重试来触发审批（本轮未走该路径）。**不要**用删除、网络、提权或用户目录做审批测试。

事件流断开演练（桥仍可访问）：

```powershell
# 指向不存在的 DSH 端口，验证 /health 降级字段与重连日志
node src/index.js --mode live --host 127.0.0.1 --port 18766 --token dev-token `
  --dsh-url http://127.0.0.1:19999 --events-max-attempts 2
(Invoke-WebRequest -Uri http://127.0.0.1:18766/health -UseBasicParsing).Content
```

## 3. 协议实现对照

### 连接 / 帧

| 方向 | type | 实现 |
|---|---|---|
| C→S | `hello` | 记录 client name/version；protocol ≠1 回 toast warn |
| C→S | `ping` | 回 `pong {at}`；另有 WS 协议层 ping/pong 每 15s 心跳，2 个周期无响应即 terminate |
| C→S | `action` | 执行后回 `action.result {id, ok, error?, data?}`；`refresh` 额外回全量 snapshot |
| S→C | `hello` | 首帧 `{server:{name,version}, protocol:1, mode}` |
| S→C | `snapshot` | 连接即发；`refresh` 触发；默认每 30s 兜底广播 |
| S→C | `agent.updated` / `agent.removed` | registry diff 推送，同一 agent 100ms 合并 |
| S→C | `account.updated` | 账户变化时推送 |
| S→C | `toast` / `pong` | 提示与心跳回应 |
| 鉴权 | `?token=` | 不匹配 → WS close 4401 |
| HTTP | `GET /health` | 200 + `{ok,mode,uptime,dshVersion,dsh:{version,connected},events:{connected,lastEventAt,...}}`；DSH/事件流断开时仍可访问 |

### Agent 映射（DSH → 统一模型）

| 统一字段 | DSH 来源 |
|---|---|
| `id` | `dsh:<sessionId>` |
| `title` | `projections.values.title`（截断 80 字符），回退 turnOutline/目录名 |
| `cwd` | `session/list[].cwd` |
| `status` | `running` → `running`；pending 审批/提问 → `waiting_approval`/`waiting_answer`；`formatStatus=migration-required` → `unavailable`（需迁移，附 `unavailableReason`）；`blank` → `idle`；15 分钟内更新或含输出 → `done`；其余 `idle` |
| `currentTask` | 运行中取 `projections.values.turnOutline` 最后一项 prompt |
| `lastOutput` | `session/wait {timeoutMs:1,maxMessages:4}` 的最后一条 assistant/message 文本（截断 600 字符）；运行中/最近更新的 agent 会按事件刷新 |
| `usage` | `tokenUsage.uncachedInputTokens/outputTokens/cacheReadTokens` + `contextPressure.pressureTokens/contextWindow`；`cost` 无公开计价，不填 |
| `pending` | DSH `$events` 转发的 `approval/request`、`user-questions/request` waterfall |
| `capabilities` | `send`/`approve` 可用（migration-required 的 `unavailable` 为 false）；`cancel` = running；`upload` = false（spike 未实现附件） |

### 动作映射

| action | DSH 调用 |
|---|---|
| `send_message {text}` | `POST /api/session/prompt {requestId,sessionId,mode:"queue",content:[{type:"text",text}]}` |
| `cancel` | `POST /api/session/cancel {request:{sessionId}}` |
| `approve {pendingId?}` | `POST /api/$events/result {clientId,eventId,outcome:{kind:"result",value:"allowed-once"}}` |
| `reject {pendingId?}` | 同上 `value:"rejected"` |
| `answer {pendingId?,answers}` | 优先 `$events/result`（value=`{answers}`）；无事件流时回落 `userQuestions/answer {agent:sessionId,callId,answer:{answers}}` |
| `new_task {text,cwd?}` | `session/create {cwd,agentPreset}` → `session/prompt`；返回 `data.agentId` |
| `refresh` | 重新拉 `session/list` + account，并回 snapshot |

### Account 映射

- `provider: "dsh"`；`profile.name/contactMasked` ← `account/getProfile`
- `balance` / `bonusWallets` ← `account/getBalance`（金额保留 2 位小数）
- `usageToday` ← 本地时区 `startOfDay` 聚合：取 `session/list` 中 `updatedAt >= 本地今日 0 点` 的会话，加总其 `tokenUsage`。
  - 字段：`inputTokens/outputTokens/cacheReadTokens/sessions`，另带 `dayStart`（本地 0 点对应的 UTC ISO）、`timezone`、`utcOffsetMinutes`、`approximate:true`、`basis`。
  - **语义限制**：`tokenUsage` 是每个会话的累计投影，不是按天账本；因此“今天活跃会话的累计 token”会高估严格意义上的今日用量（尤其是跨天长会话）。头显应把 `approximate:true` 当作“近似值”展示。
  - **成本**：DSH 无公开计价依据，`cost` 固定为 `null`、`costAvailable:false`；**不再用 0 冒充“已计算且免费”**。需要金额时以 `balance` 钱包为准。
- demo 模式同样返回 `cost:null` / `costAvailable:false`（mock token 仅用于演示）。

## 4. 鉴权与安全

- **owner cookie 只在内存**：不打印、不写盘、不进日志；日志只记方法/数量/错误码等元数据。
- live 鉴权两条路（优先 launch token，失败回落离线派生）：
  1. `--dsh-token <启动 URL 或 token>`：`GET /?token=` → 303 → `Set-Cookie`（仅限 loopback 目标，拒绝把 token 发往非 loopback）；
  2. `~/.dsh/.credentials.yaml` → `records["client-connection/browser-session"].payload.secret` → 对 `authority` 做 HMAC-SHA256 派生 owner cookie（与 `dsh web` 自身 cookie 算法一致，已实测对 10039 有效）。
- owner cookie 等价本机高权限，桥默认只绑 loopback；`--host 0.0.0.0` 仅用于模拟器/真机联调，切勿暴露公网。
- 头显侧只拿到脱敏后的 Agent/Account 数据与 dev token；不会拿到 DSH 凭据。
- spike 无 TLS、无设备配对（MVP 再做 PIN → device token / TLS）。

## 5. 已验证（2026-11-11，DSH 0.2.2-rc.1 / 10039）

- **demo 模式**：`/health` → `{"ok":true,"mode":"demo","uptime":…,"dshVersion":"mock-0.1.0","dsh":{"version":"mock-0.1.0","connected":false},"events":{"connected":false,"lastError":"demo mode has no DSH event stream"},"degraded":false}`；snapshot 含 3–4 个 mock agent 与 account；approve/answer/send_message/cancel/new_task/refresh 均回 `ok:true` 并推送 `agent.updated`；错误 token → close 4401。
- **live 只读**：cookie 离线派生成功；`session/list` 217 个会话（running 2），统一模型 217 个 agent；account profile/balance 成功；`$events` 流 ready；`/health` → `{"ok":true,"mode":"live","uptime":6,"dshVersion":"0.2.2-rc.1","dsh":{"version":"0.2.2-rc.1","connected":true},"events":{"connected":true,...},"degraded":false}`。
- **事件流韧性**（2026-11-11，隔离假 WS 服务 + 死端口实况桥）：`$events` ready 后被服务端关闭 → 按 1s/2s 退避重连并打印 `reconnect n/max in …ms`；`maxAttempts=3` 时第 3 次断开后 `exhausted=true`、不再重连。指向不存在的 DSH 端口启动 live 桥时，`/health` 仍 200，`events.connected=false、exhausted=true、lastError=ECONNREFUSED`、`degraded=true`。
- **审批闭环（隔离测试会话 `session-096b68ec-6f71-47f3-9cd9-3057b04b5a90`，cwd `%TEMP%\agent-cockpit-approval`，standard preset）**：`$events` 收到 `approval/request`（tool `pwsh`，reason 为升级 sandbox 写 `approval-probe.txt`）→ 桥 WS snapshot 出现 `waiting_approval pending=1` → `node test-client.js --action approve` 回执 `allowed-once` → 会话日志 `approval/asked`/`approval/decided(allowed-once)` → 文件成功写入 `hello` → `session/cancel` accepted。未操作任何用户既有会话。
- **账户语义**：live `usageToday` 为本地时区（Etc/GMT-8，`dayStart=2026-11-10T16:00:00.000Z`）聚合，`cost:null`、`costAvailable:false`、`approximate:true`；demo 同样不再伪造 cost。
- **鉴权回落**：伪造 launch token → 记元数据后回落凭据派生并正常工作；凭据缺失 → 友好报错退出码 1。

## 6. 已知限制 / 风险

1. **DSH 内部 API 无兼容承诺**：仅对 0.2.2-rc.1 实测；版本变化（0.1.7→0.2.2 已有差异）需适配。`/health` 的版本号从带 cookie 的启动 HTML 解析。
2. **审批已现场验证，但只覆盖 escalation 路径**：低危测试用 read-only 沙箱拒绝写入 → 模型按工具说明用 `sandbox_permissions="workspace-write"` 重试 → `approval/request` → 桥 `$events/result allowed-once`。未触发/验证 `user-questions` 现场路径；审批对象是实验会话，不代表所有工具都会 ask。
3. **桥不暴露 `/permission` 等 slash 命令**：测试里切 read-only 走的是 DSH `commands/execute`（隔离会话），桥侧只有 prompt/cancel/approve/reject/answer/new_task/refresh。若产品需要头显切换权限档位，应新增受控 action 与二次确认，不宜直通任意命令。
4. **`session/cancel` 后的会话状态**：DSH 侧保留该测试会话（API 无删除方法）；测试目录 `%TEMP%\agent-cockpit-approval` 与 `%TEMP%\agent-cockpit-test` 可手动清理。
5. **`formatStatus=migration-required`** 的旧会话映射为 `unavailable`（“需迁移”，附 `unavailableReason`，`send/approve/cancel=false`），避免误操作与误标“错误”。
6. **`--max-agents>0` 裁剪时**，滑出窗口的 agent 会收到 `agent.removed`，可能造成列表抖动；默认 0（全部）不裁剪。
7. **`cost` 无公开计价模型**：`cost` 为 `null`、`costAvailable:false`；`usageToday` 是“今日活跃会话的累计 token”近似值，不是按天账本，头显不要把 token 直接换算成金额。
8. **事件流重连上限**：`$events` 连续失败达到 `--events-max-attempts` 后停止重连，需重启桥；断线期间的审批/提问不会补发（DSH waterfall 只转发在线事件），恢复后会清空旧 pending 并以 `session/list` 重建状态。
9. Claude Code / Codex 适配未包含在本 spike（报告建议的 C 兜底方案，后续追加 Adapter）。
10. 明文 WS + 固定 dev token；未经 TLS/配对，禁止公网暴露。

## 7. 目录

```
bridge/
├─ package.json          # type=module，deps: ws + yaml
├─ README.md
├─ test-client.js        # 自测 WS 客户端（snapshot/action/回执）
└─ src/
   ├─ index.js           # CLI、LiveEngine（映射/事件/动作）、启动与配对打印
   ├─ auth.js            # launch token 换取 / credentials 离线派生 owner cookie
   ├─ dsh.js             # POST /api/<ns>/<method> RPC 客户端 + $events mux 订阅
   ├─ registry.js        # 统一 Agent 模型映射 + 100ms 合并/去重 registry
   ├─ mock.js            # demo 模式脚本化 mock engine
   └─ server.js          # WS 服务、心跳、健康检查、动作回执
```
