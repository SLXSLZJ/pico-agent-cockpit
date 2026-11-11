# 方向评估：头显端多 Agent 工作台（Spatial Agent Cockpit）

> 日期：2026-11-11 ｜ 赛道：PICO Space Program 2026 · PICO Spatial（Spatial SDK / Kotlin）
> 结论：**可行（技术 4/5）**，建议先做 3 天技术验证（spike），通过即立项。
> 关联：`../environment.md`（环境与工程）、`dsh-bridge-internal-report.md`（内部技术报告，含敏感细节，勿提交公开仓库）

## 1. 产品定义

一句话：**头显里的“AI 同事座舱”**——把电脑上多个 Agent 的状态、待办、产出、账户额度，变成用户周围的空间化“工位”；用凝视+捏合审批、快捷指令/语音下命令，**不串流桌面**。

核心差异（相对串流/Virtual Desktop）：
- 不搬运像素，只搬运**状态语义**；头显端原生渲染、低带宽、可离线演示；
- 用空间位置/距离/方向音表达**优先级与注意力**，不是把桌面放大。

## 2. PC 侧信息获取（DSH 桌面版实测）

- 版本：桌面版 `DSH 0.2.2-rc.1`（10039，由 `dsh-desktop-host` 加载 asar + desktop profile）；PATH 上的 npm `dsh` 是 `0.1.7-rc.2`，**两者 API/日志不兼容**。
- 鉴权：`GET /?token=<启动 URL>` → 303 + `dsh-auth-<b64url(sha256(authority))>` Cookie（30 天）；无 Cookie → 401。
- 协议：`POST /api/<ns>/<method>`（`client-request` 信封 + `rpcId` + `payload.args`）；流式 `WS /api/remote.mux`（open/item/end/error）。
- 已实测端点：
  - 读：`session/list`（211 条，含 running、tokenUsage、sessionStats）、`session/state`、`session/page`、`session/events`、`session/wait`、`session/follow`（snapshot + 增量）
  - 写：`session/create`、`session/prompt`（`accepted:true`）、`session/cancel`、`uploadFileBinary`（`receiptId`，可作为 prompt 的 file 附件）
  - 账户：`account/getBalance`（CNY + bonusWallets）、`account/getProfile`（掩码手机）、`getState`
  - 审批/提问：`$events` waterfall 帧 → `POST /api/$events/result`（`allowed-once` / `rejected`）；`userQuestions/answer`（0.2.2 新增）
  - 后台：`job/*`、`observe*`
  - 用量：会话 `tokenUsage/sessionStats/contextPressure`；projcache `tokenMeasurement`
- 适配器（MVP 范围外、可后续接）：Claude Code 读 `~/.claude/projects/**.jsonl` 与 `~/.claude/sessions/*.json`；Codex 读 `~/.codex/sessions/**/rollout-*.jsonl.zst`（`token_usage_record`、`task_complete`）；两者余额接口未验证。

> 安全：DSH Cookie/secret 只留在 PC 桥；头显只持有一次性配对 token 换来的设备 token。研究阶段的“离线派生 Cookie”手法**不进入产品**。

## 3. 头显侧能力与约束（PICO OS 6 / 模拟器实测）

- 网络：标准 Android 栈可用（OkHttp/Ktor/WebSocket/TCP/UDP）；需自声明 `INTERNET`；`targetSdk=35` 下 `ws://` 需 `usesCleartextTraffic` / network-security-config（官方无文档，需自测）；支持 NSD/mDNS。
- 模拟器：Android 16 / API 36；QEMU NAT guest `10.0.2.16`，网关 `10.0.2.2`；**PC 服务经 `10.0.2.2` 可直连（已实测 200）**；UDP 单播、`adb reverse` 均通。
- 真机：`pico-cli device connect` + （开发期）`adb reverse`；正式用局域网 IP。
- 输入：软键盘可用（默认 IME=`PicoIME`）；麦克风 + `RECORD_AUDIO` 存在；**无 ASR**（无 RecognitionService / GMS）→ 语音需 PC 端 STT；物理键盘跟踪仅限 PICO 官方键盘。
- 通知/后台：无 GMS/FCM；`notification/pxr_notification + POST_NOTIFICATIONS` 存在，系统角标未验证；官方示例按“ON_PAUSE 释放、ON_RESUME 重建”设计，**后台长连接未验证** → 产品定位为“前台陪伴窗 / 专注座舱”，断线用 `session/follow` snapshot 回补。
- 空间音频：`ObjectAudioComponent` / `playSystem(SpatialSoundEffect)` 可做方向提示音。
- 性能：非焦点窗口降帧、Compose 高频写 state 有成本 → **状态刷新合并 ≤5–10 Hz**。

## 4. 推荐架构

```
PICO Spatial App (Kotlin)
  Agent Pods(多窗口) / Main 详情窗 / Inbox(Augment) / Wallet(Subwindow) / Demo 回放
        ⇅ WSS（局域网，自签 TLS + 指纹固定，设备 token）
PC Bridge daemon (Node)
  持有 DSH owner Cookie → 127.0.0.1:10039 /api + WS
  事件归一化 / 账户聚合 / STT（录音转文字） / 版本探测与健康检查
  适配器：DSH（全功能）、Claude Code（只读）、Codex（只读）、Mock（演示）
        ⇅ 本机文件兜底（jsonl.zstd / projcache）
```

统一事件模型（建议）：`Agent{ id, kind, name, status(idle|running|waiting_input|waiting_approval|done|failed), currentTask{id,title,progress}, usage{tokens,cost,currency}, account{provider,plan,balance?,quota?}, capabilities{send,approve,files} }` + 事件 `agent.updated / task.updated / output.appended / approval.requested / question.requested / usage.updated`；命令 `send_message / approve / deny / answer / cancel / new_task / upload_file`。

配对与安全：
- PIN/二维码 → 一次性 token（5 分钟）→ 设备 token；WSS 自签 + 指纹固定；
- 仅绑定具体网卡/Tailscale，**禁止 0.0.0.0 与公网**；默认只读模式，控制动作二次确认；审计日志。

## 5. 可行性评分

| 维度 | 评分 | 依据 | 风险 |
|---|---|---|---|
| PC 数据/控制 | 4.5/5 | 端点实测；审批仅代码核对 | 内部 API 无兼容承诺 |
| 头显网络 | 4/5 | 模拟器 10.0.2.2 实测通 | 真机配网/防火墙 |
| 多窗口空间 UI | 5/5 | 已有可运行多窗口+3D demo | — |
| 输入 | 3/5 | 软键盘可用；无 ASR；语音需 PC STT | 长文本输入难 |
| 后台/通知 | 2.5/5 | 无推送、后台保活未验证 | 不能做常驻提醒 |
| 账户数据 | 4/5 | DSH 余额/用量实测；CC/Codex 余额缺 | 数据不全/隐私 |
| 评审可体验性 | 3.5/5 | 真实价值强、差异化明确 | 评审无 PC 桥 |
| **综合** | **4/5** | 技术成立、价值真实 | 需 Demo 模式 + 安全兜底 |

## 6. MVP 与 3 天 spike

MVP：PC 桥（DSH 适配 + Mock）、头显 App（Pods/主窗/Inbox/Wallet）、控制（prompt/cancel/审批）、配对安全、**Demo Mode**、账户卡。

3 天 spike（Go/No-Go）：
1. 桥接：token→Cookie→`session/list` + `session/follow` 实时事件；
2. 头显：模板 + INTERNET + 明文例外 → 模拟器连 `10.0.2.2`，3 个 Agent 状态卡随 WS 更新；
3. 控制：`session/prompt` 发“继续”，主窗显示新输出；
4. 多窗口：3 Pods + 主窗 + Inbox，≤5 Hz 刷新稳定 10 分钟。

失败降级：只读监控 + 新建任务 + Demo 回放（仍可参赛）。

## 7. 风险登记

1. DSH 内部 API 升级易断 → 版本锁定（0.2.2-rc.1）+ 健康检查 + 文件兜底 + 适配层；
2. owner Cookie 等同本机 RCE → 仅本机持有、设备 token 隔离、只读默认、限流审计；
3. 头显无 ASR / 后台不保活 → 快捷指令优先、PC STT、前台陪伴窗定位；
4. 评审无 PC 桥 → Demo Mode 强制内置，提交视频覆盖完整链路；
5. 账户信息敏感 → 脱敏、只读、可关闭。

## 8. 待确认

- “账户情况”口径（DSH 余额/额度 vs 各 agent 订阅/用量）；
- 范围（仅 DSH vs 多 agent；建议 DSH 全功能 + CC/Codex 只读 + Mock）；
- 是否接受 PC 端桥接 daemon（及 Demo 模式兜底）；
- 输入优先级（快捷指令 / 语音 / 软键盘）。
