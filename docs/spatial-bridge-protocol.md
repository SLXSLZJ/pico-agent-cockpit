# Spatial Bridge 协议 v0（Spike）

> 目标：PC 桥 daemon ↔ PICO 头显 App 的最小可用协议。Spike 阶段用明文 WS + 固定 dev token；MVP 再加 TLS/配对/设备 token。
> 传输：WebSocket，默认 `ws://<PC-IP>:8765/ws`（模拟器从 app 内访问宿主机用 `10.0.2.2:8765`）。

## 1. 连接与鉴权（Spike）

- 客户端连接：`ws://host:8765/ws?token=dev-token`
- 服务端校验 token 后发送 `hello`；token 错误 → 关闭码 4401。
- MVP 替换：`POST /pair`（6 位 PIN）→ `device_token`；头显存 device token；连接带 `?device=<token>`。

## 2. 消息信封

所有帧为 JSON 文本，顶层必须有 `type`。

### Server → Client

| type | 载荷 | 说明 |
|---|---|---|
| `hello` | `{server:{name,version}, protocol:1, mode:"live"|"demo", agents?:Agent[]}` | 连接成功后首帧 |
| `snapshot` | `{agents: Agent[], account?: Account, at:number}` | 全量快照（可多次） |
| `agent.updated` | `{agent: Agent, at:number}` | 单 agent 增量 |
| `agent.removed` | `{agentId:string}` | 移除 |
| `account.updated` | `{account: Account}` | 账户/用量 |
| `toast` | `{level:"info"|"warn"|"error", text:string}` | 提示 |
| `notification` | `{id, kind, level, agentId?, title, body, at}` | 头显通知：`kind` = `agent_completed` / `waiting_approval` / `waiting_answer` / `error`；桥端按 `(agentId, kind, at)` 去重 |
| `pong` | `{at:number}` | 心跳回应 |

### Client → Server

| type | 载荷 | 说明 |
|---|---|---|
| `hello` | `{client:{name,version}, protocol:1}` | 可选（连接已有 token） |
| `action` | `{id:string, action:"send_message"|"cancel"|"approve"|"reject"|"answer"|"new_task"|"refresh", agentId?:string, payload?:object}` | 指令；服务端回 `action.result` |
| `ping` | `{at:number}` | 心跳 |

### 服务端回执

| type | 载荷 |
|---|---|
| `action.result` | `{id, ok:boolean, error?:string, data?:object}` |

### 通知触发规则

- 首次连接/首次刷新（`initial`）不补发历史通知，避免重连刷屏；
- DSH / Claude Code / Codex 的 Agent 从 `running` / `waiting_*` 进入 `done` 且产生新输出 → `agent_completed`；
- 新出现 `pending` → `waiting_approval` / `waiting_answer`；
- 新进入 `error` → `error`；
- 同一通知由桥端去重，App 端再按 `id` 去重，最多保留最近 20 条；
- `body` 为最近输出去掉 Markdown 标记后的纯文本摘要（约 180 字），避免把大段 Markdown 塞进通知。

## 3. 统一数据模型

```jsonc
// Agent
{
  "id": "dsh:session-xxxx",        // source:sourceId
  "source": "dsh" | "claude-code" | "codex" | "mock",
  "title": "修复登录接口测试",
  "cwd": "D:\\work\\proj",          // 可选
  "status": "running" | "waiting_approval" | "waiting_answer" | "done" | "error" | "idle" | "unavailable",
  "unavailableReason": "该会话由旧版 DSH（0.1.7）创建，需迁移后才能读取", // 仅 status=unavailable
  "currentTask": { "id": "t1", "title": "运行测试", "progress": 0.6 },
  "pending": [                       // 待用户处理
    {
      "id": "evt-123",
      "kind": "approval" | "question",
      "tool": "shell", "command": "npm test", "reason": "需要执行命令",
      "questions": [{ "id": "q1", "header": "选择分支", "options": [{ "label": "main" }], "multiSelect": false }]
    }
  ],
  "lastOutput": { "text": "已修复 3 个用例…", "at": 1762840000000 },
  "lastUserInput": "请修复登录接口的空 token 处理，并补充回归测试。", // 最近一轮用户指令（来自 DSH turnOutline）
  "turnCount": 43, // 会话总轮次（DSH sessionStats.turns），对话轮次选择器用
  "usage": {
    "inputTokens": 1234,          // 未命中缓存的新输入
    "outputTokens": 567,
    "cacheReadTokens": 890,       // 命中缓存读取
    "cacheWriteTokens": 0,        // Claude 缓存写入；DSH/Codex 通常为 0
    "lastInputTokens": 120,       // 最近一次 API 调用/一轮的输入（有则显示）
    "lastOutputTokens": 80,
    "lastCacheReadTokens": 640,
    "lastCacheWriteTokens": 0,
    "contextUsed": 12345,
    "contextWindow": 128000,
    "cost": 0.12,
    "costCurrency": "CNY",        // DSH 官方价为 CNY；Claude/Codex 公开价为 USD
    "costNote": "按 DeepSeek 官方 token 价估算…", // 估算口径，UI 以“估算”展示
    "model": "deepseek-flash"     // 会话实际模型；未知模型不做价格猜测
  },
  "capabilities": { "send": true, "approve": true, "cancel": true, "upload": true },
  "updatedAt": 1762840000000
}

// Account
{
  "provider": "dsh",
  "profile": { "name": "LZJ", "contactMasked": "135******36" },
  "balance": [{ "currency": "CNY", "amount": 31.06 }],
  "bonusWallets": [],
  "usageToday": { "inputTokens": 0, "outputTokens": 0, "cost": 0.0 },
  "updatedAt": 1762840000000
}
```

**用量口径**

- DSH：token 来自会话 `tokenUsage` projections，是实际累计值；成本按会话实际模型和 DeepSeek 官方 CNY 单价估算。
- Claude Code / Codex：token 来自本机 JSONL 日志（会话累计）；`last*` 取最近一次可识别的 API 调用/轮次，日志不提供时省略。
- Claude / Codex 成本是公开单价（USD）估算，不是账单金额；未知模型只显示 token，不做价格猜测。
- `cacheWriteTokens` 仅 Claude Code 有值；`cacheReadTokens` 表示命中缓存的输入读取。
- UI 必须显示“估算/未计价”，不能把估算值伪装成官方账单。

## 4. 动作语义

| action | payload | DSH | Codex（实验可写） |
|---|---|---|---|
| `send_message` | `{text:string}` | `session/prompt {requestId, sessionId, mode:"queue", content:[{type:"text",text}]}` | `thread/resume` + `turn/start`（app-server JSON-RPC） |
| `cancel` | `{}` | `session/cancel {request:{sessionId}}` | `turn/interrupt {threadId, turnId}` |
| `approve` | `{pendingId:string, value:"allowed-once"}` | `POST /api/$events/result {clientId,eventId,outcome:{kind:"result",value}}` | 审批请求回 `{decision:"accept"}` |
| `reject` | `{pendingId:string}` | 同上 `value:"rejected"` | 审批请求回 `{decision:"decline"}` |
| `answer` | `{pendingId:string, answers:[{id,selected,custom?}]}` | `userQuestions/answer` | 暂不支持 |
| `new_task` | `{text:string, cwd?:string}` | `session/create` → `session/prompt`；返回新 agentId | 暂不支持 |
| `refresh` | `{}` | 重新拉 `session/list` | 重新扫描 Codex 文件源 |

Codex 可写适配把 app-server 的 `item/agentMessage/delta`、`turn/started|completed`、`thread/status/changed`、`thread/tokenUsage/updated` 映射成 `agent.updated`；审批请求会以 `pending` 形式下发，审批结果通过 `pendingId` 回传。Claude Code 仍为只读。

Codex 线程是单写入者：桥在发送/运行/审批期间持有 writer，一轮完成后约 8 秒自动关闭 app-server 释放；若电脑端 Codex Desktop/TUI 已打开同一线程，头显发送会被拒绝，不会破坏电脑端会话。

## 5. 演示模式（Demo Mode）

- 桥以 `--demo` 启动：无 DSH 连接，按脚本周期推送 mock agents（running → waiting_approval → done），支持动作回执（模拟成功）。
- 头显 App 自动降级：WS 连不上 2 秒 → 进入内置 demo 数据 + 提示“演示模式”。
- 评审可体验：App 单独安装即可演示，不需要 PC 桥。

## 6. 健康检查

- 桥 `GET /health` → `{ok:true, dsh:{version,connected:boolean}, mode:"live"|"demo", uptime}`。
- 头显显示连接状态：连接中/已连接/演示模式/错误。

## 7. 状态刷新约束（头显侧）

- 桥端合并事件：同一 agent 100ms 内合并；全量 snapshot 每 30s 兜底。
- 头显 UI 刷新 ≤5 Hz（非焦点窗 ≤2 Hz）；Compose state 用不可变数据类整体替换，避免每帧写。

## 8. 局域网配对与发现（v0.1 新增）

目标：头显不再手输 IP / port / token，只输入 PC 桥窗口显示的 4 位配对码。

### 8.1 UDP 发现
- 端口：UDP `8766`（可用 `--pair-port` 修改）
- App 广播（同时向 `255.255.255.255:8766` 与模拟器宿主 `10.0.2.2:8766` 发送）：
  ```json
  {"service":"pico-agent-bridge","type":"probe","protocol":1}
  ```
- 桥向发送方单播回复：
  ```json
  {"service":"pico-agent-bridge","type":"announce","protocol":1,
   "name":"LZJ-PC","httpPort":8765,"wsPort":8765,"version":"0.1.0"}
  ```
- `announce` 不包含配对码；配对码只显示在 PC 桥窗口。

### 8.2 HTTP 配对
- `POST http://<pc>:<httpPort>/pair`
  ```json
  {"pin":"1234","name":"PICO Headset"}
  ```
  成功 `200`：
  ```json
  {"ok":true,"token":"<64 hex>","name":"PICO Headset","wsPort":8765,
   "server":{"name":"pico-space-bridge","version":"0.1.0"}}
  ```
  失败：`400`（`invalid_pin` / `pin_expired` / `invalid_body`）或 `429`（`too_many_attempts`），body 含 `error` 与中文 `message`。
- `GET /pair/info`：返回服务名、`pinRequired`、已配对设备数，不返回配对码。
- 配对码规则：4 位数字、30 分钟有效、最多 8 次尝试、每次配对成功后自动轮换；**过期后桥会自动生成新码并在 PC 窗口打印（无需重启）**。
- 设备 token：32 字节随机数的 64 位十六进制，桥端只存 `sha256(token)`，文件 `~/.pico-space-bridge/devices.json`。

### 8.3 WebSocket 鉴权
- `ws://<pc>:<wsPort>/ws?token=<设备 token 或 dev token>` 均可；
- `/health` 新增 `pairing: {enabled, devices, pinExpiresAt, attempts}`。

### 8.4 历史对话分页
- `GET /history?token=<device|dev token>&agentId=dsh:<sessionId>&offset=<1|2|...>`
- 返回一整轮「用户指令 + Agent 输出」，用于头显「最近对话」翻页：
  ```json
  {"ok":true,
   "turns":[{"turn":41,"prompt":"怎么内容显示不完整","response":"……完整 Markdown……","at":1794412393000}],
   "total":41,"hasMore":true,"offset":1}
  ```
- `offset=1` 表示上一轮（相对当前直播卡片），`2` 表示再上一轮；`hasMore=false` 表示已到最早。
- 数据来源：DSH `session/page` 事件流（不是 turnOutline，后者响应只有约 120 字摘要）；
  prompt 会去掉 Harness 追加的 `Time sampled …` 元数据；prompt/response 各上限 50,000 字符。
- 认证：`token` 为配对设备 token 或 dev token；无 token → 401。
