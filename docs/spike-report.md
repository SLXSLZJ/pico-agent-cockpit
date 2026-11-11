# Spike 报告：头显端多 Agent 工作台（2026-11-11）

> 结论：**4 项验证全部通过，端到端链路已跑通**。建议进入 MVP。
> 证据截图：`docs/screenshots/agent-cockpit-live.png`、`agent-cockpit-demo-multiwindow.png`

## 1. 目标与结果

| # | 验证项 | 结果 | 证据 |
|---|---|---|---|
| 1 | PC 桥读取 DSH 状态/账户 | ✅ | live `/health` → `0.2.2-rc.1 / connected:true`；`session/list` 215 条；`account/getBalance` 成功 |
| 2 | 头显 App 经模拟器连 PC 桥 | ✅ | 日志 `BridgeClient: connected to ws://10.0.2.2:8765/ws`；桥日志 `client #2 hello: agent-cockpit@0.1.0` |
| 3 | 多窗口 UI（主窗 + Agent 看板 + 钱包） | ✅ | 截图 `agent-cockpit-demo-multiwindow.png` / `agent-cockpit-live.png` |
| 4 | 控制链路（prompt/cancel/审批回执） | ✅（桥侧） | `bridge/test-client.js` 验证 demo 全动作 + live 测试会话 `session/create → session/prompt accepted → done("OK") → cancel` |

**Live 截图里可见**：真实 DSH 会话标题、真实余额 **¥25.46**、已连接状态、210+ 全局待办计数；**Demo 截图**：3 个 mock agent 的待批准卡片 / 继续 / 停止 / 刷新 / Agent 看板 / 钱包。

## 2. 交付物

- PC 桥：`bridge/`（Node ESM，`src/{index,auth,dsh,registry,mock,server}.js` + `test-client.js` + `README.md` + `SELF-TEST.md`）
- 头显 App：`app/`（AgentDetailPage / AgentBoardPage / WalletPage / BridgeClient / DemoData / 统一模型；3 个 WindowContainer）
- 协议：`docs/spatial-bridge-protocol.md` v0
- 调研：`docs/research/agent-cockpit-feasibility.md`、`dsh-bridge-internal-report.md`（内部）

## 3. 运行方式（Spike）

```powershell
# 1) 桥（二选一）
cd D:\工作区\pico-space-2026\bridge
node src/index.js --mode live --host 127.0.0.1 --port 8765 --token dev-token --dsh-url http://127.0.0.1:10039
node src/index.js --mode demo --host 127.0.0.1 --port 8765 --token dev-token

# 2) App
$env:ANDROID_HOME='C:\Users\NewUser\AppData\Local\Android\Sdk'
cd D:\工作区\pico-space-2026
.\gradlew.bat :app:assembleDebug --no-daemon
pico-cli app install app\build\outputs\apk\debug\app-debug.apk --replace
pico-cli app launch com.pico.spacedemo
pico-cli capture screenshot -o docs\screenshots\shot.png --replace
```

## 4. 发现的问题（MVP 必修）

1. **连接竞态**：App 3s 未连上就进 Demo；本次冷启动 ~15s 才连上（模拟器启动期），导致先显示演示数据、后切真实数据。→ 改为“连接中 10s + 连接成功后停 Demo 并清空 mock”。
2. **WS 断连一次（1006）**：桥日志出现 client #1 1006 后 client #2 重连成功。→ 客户端补应用层心跳/超时，桥侧补 ping 超时清理与日志。
3. **大快照性能**：215 个 agent、~72KB snapshot，看板全量渲染导致主线程掉帧（Skipped 69 frames）。→ MVP 只显示「运行中/待处理/最近 N 条」，其余折叠；分页/懒加载。
4. **输入不可自动化**：模拟器不接受 adb 合成点击，按钮动作只能人工点验；审批/动作路径已在桥侧用 test-client 验证。→ MVP 加“演示脚本自动演示模式”，并人工验收一次。
5. **明文 WS + dev token**：仅本机/可信网段；真机需 LAN IP + 防火墙放行，后续换自签 wss + 设备 token。
6. **审批现场未触发**：$events 审批接口按源码映射，尚未遇到真实审批；下一轮用低危工具触发一次（隔离会话）。

## 5. 下一步（MVP，2 周）

- 第 1 周：连接稳定性（竞态/心跳/重连）、Agent 列表过滤与分页、真实审批/问答闭环、动作二次确认、账户卡数据真实化。
- 第 2 周：Claude Code/Codex 只读适配、Demo Mode 完整化（评审无桥可体验）、配对 PIN/设备 token、wss、素材/截图/视频与 README。
- 与赛事：11/25 开放提交即交首版；12/19 09:00 截止；38 天总窗口。

## 6. 首轮修复记录（2026-11-11 18:10）

**问题**：用户看到「状态均显示错误 + 最近输出：会话日志需迁移」。根因：10 个 DSH 0.1.7 时期创建的会话被 0.2.2 标记为 `formatStatus=migration-required`；桥接层最初把它映射成 `status=error` 并把提示写进 `lastOutput`，而这些会话在升级时 `updatedAt` 被刷新，排序靠前且被默认选中。

**修复**：
- 桥：新增 `unavailable` 状态；`unavailableReason` 独立字段；不再伪造 `lastOutput`；该状态禁用 send/approve/cancel。
- App：新增 `AgentStatus.UNAVAILABLE`（“需迁移”，琥珀色）；详情页显示“此会话暂不可用”说明卡；看板可用 Agent 优先、需迁移会话折叠到底部并计数；默认选中优先可用 Agent；看板只渲染前 60 个可用 + 12 个需迁移。
- 验证：快照 `running:1, done:3, idle:201, unavailable:10`（无 error）；截图 `docs/screenshots/agent-cockpit-live-fixed.png`。

## 7. MVP 第一周进展（2026-11-11 18:35）

**App（已验证）**
- 连接：Demo 兜底 10s；`lastFrameAt` 看门狗 15s 检查 / 45s 无帧强制重连；live 帧到达后停止 DemoData 并清空 mock 快照。
- 看板：默认「活跃」（running/waiting/done），另有「全部」「需迁移」；首屏 60、加载更多 +60；头部显示总数/待办/需迁移。
- 副窗摆放：以主窗 `YourPlanarWindowContainer` 为固定锚点——看板在右、钱包在下（不抢主视野）。实测截图 `docs/screenshots/agent-cockpit-mvp-w1.png`。
- 用量：无计价依据时显示「—（未计价）」。
- 最近输出：全宽主区域 + 完整 Markdown 渲染（不截断）。

**桥（已验证）**
- `/health` 新增 `dshVersion / events.{connected,lastEventAt,lastReadyAt,reconnectAttempts,maxAttempts,retryDelayMs,nextRetryAt,exhausted,lastError} / degraded`；8765 live 实例实测返回 `dsh.connected=true, events.connected=true, degraded=false`。
- 事件流韧性：ready 后服务端关闭 → 1s/2s/4s 指数退避重连（单次上限 30s），连续失败达 `--events-max-attempts` 后置 `exhausted=true` 并停止重连；DSH 不可达时 `/health` 仍 200 且 `degraded=true`。
- **审批闭环现场验证成功**（隔离会话 `session-096b68ec-6f71-47f3-9cd9-3057b04b5a90`，cwd `%TEMP%\agent-cockpit-approval`，standard preset）：
  1. 该会话切 `read-only` 后发“把 hello 写入 approval-probe.txt”的 prompt；
  2. 沙箱拒绝后模型按工具说明以 `sandbox_permissions=workspace-write` 重试 → `$events` 收到 `approval/request`（tool `pwsh`，escalation reason）；
  3. 桥 WS 快照出现 `waiting_approval pending=1`；
  4. `test-client.js --action approve` → `$events/result allowed-once` → 会话日志 `approval/asked` / `approval/decided(allowed-once)` → 文件真实写入 `hello`；
  5. `session/cancel` accepted。用户既有会话全程只读，未发送任何动作。
- 账户语义：`usageToday` 按本地时区（Etc/GMT-8）聚合今日会话 token；`cost:null, costAvailable:false, approximate:true`，不再用 0 冒充已计价。
- 修复 README 中旧状态映射（`migration-required` → `unavailable`，非 `error`）。

## 8. MVP 第二周进展（2026-11-11 19:10）

**桥：多 Agent 只读适配（已验证）**
- `--sources dsh,claude,codex`：三源合并快照 **278 个 Agent = DSH 220 + Claude Code 19 + Codex 39**。
- `/health.sources`：`dsh{count:220,connected:true}`、`claude{count:19}`、`codex{count:39}`，`degraded=false`。
- 1.5s 轮询差分推送 `agent.updated` / `agent.removed`；Claude/Codex 为只读（capabilities 全 false，动作返回 ok:false）。
- DSH 凭据缺失时文件源仍可工作（只剩 19 个 Claude agent + degraded=true）；坏文件只记 `lastError`，进程不崩。
- 限制：只读源无 pending/currentTask；状态最多滞后 1.5s；Claude 元数据仅覆盖部分会话；Codex `.zst` 需 Node ≥22.15/24；usage 为累计 token，无 cost。

**App：第二周体验（已验证构建/安装）**
- 连接设置窗（`Settings`，720×560）：Host/Port/Token + 保存并重连（SharedPreferences 持久化）。
- 动作 feedback：action.result toast + 成功后自动 refresh；详情页保留「上次动作」。
- DEMO 模式顶部提示卡；演示循环覆盖 运行中→待批准→已完成（Markdown）→空闲，刷新可重置。
- 输出区切换 Agent 自动滚顶；看板 pending badge；钱包「最近心跳：HH:mm:ss · 心跳正常」；成本仍「—（未计价）」。
- 实测：多源桥启动后 App 快照 278 个 Agent，看板头部显示「总数 278」，连接状态正常。





