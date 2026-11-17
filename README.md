# Agent 驾驶舱（PICO Space Program 2026 · PICO Spatial 赛道）

头显里的「AI 同事座舱」：主窗是 Agent 看板首页，点卡片进入单会话详情；把电脑上多个 AI Agent（DSH / Claude Code / Codex）的状态、待办、产出、账户额度变成周围的空间化面板；凝视+捏合审批、快捷指令/语音下命令，Agent 完成一轮输出时弹出空间通知，**不串流桌面**。

> 参赛方向最终以 `docs/research/agent-cockpit-feasibility.md` 为准；当前处于 MVP W3（首次引导 / 演示模式 / 局域网配对 / 评委体验包）。

## 结构

```
app/       PICO Spatial 头显应用（Kotlin + Compose + SpatialUI）
bridge/    PC 桥 daemon（Node ESM）：DSH Web API + WS、Mock 演示、Claude 只读 / Codex 可写适配
docs/      协议、Spike 报告、技术调研、截图
scripts/   本地验证脚本
```

## 快速开始

```powershell
# 1) 启动模拟器（PICO OS 6）
pico-cli emulator start --avd Pico_Emulator_6_1

# 2) 启动 PC 桥（live：自动发现本机 DSH 端口，可叠加 Claude 只读 / Codex 可写源；demo：内置 3 个 mock Agent）
cd bridge
node src/index.js --mode live --sources dsh,claude,codex --host 127.0.0.1 --port 8765 --token dev-token
# 或
node src/index.js --mode demo --host 127.0.0.1 --port 8765 --token dev-token

# 3) 构建并安装 App
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
cd ..\app\..
.\gradlew.bat :app:assembleDebug --no-daemon
pico-cli app install app\build\outputs\apk\debug\app-debug.apk --replace
pico-cli app launch com.pico.spacedemo
```

- App 通过 `ws://10.0.2.2:8765/ws?token=dev-token` 连接桥（模拟器内 10.0.2.2 = 宿主机 loopback；真机改 `BridgeConfig.HOST` 为 PC 局域网 IP）。
- 无桥时 10 秒后自动进入内置 Demo 模式，评审无需 PC 也能体验。
- 已实测 DSH **0.2.2-rc.3**：新版 DSH 可能随机分配 Web 端口（如 14640），桥会自动发现端口；246 个真实会话、事件流、账户和历史读取正常。

## 文档

- **评委/用户快速开始：[docs/judge-quickstart.md](docs/judge-quickstart.md)**
- **SSH 远程 DSH（实验）：[docs/ssh-remote.md](docs/ssh-remote.md)**
- **DSH Remote 传输原型（实验）：[docs/remote-transport.md](docs/remote-transport.md)**
- **3 分钟演示视频脚本：[docs/demo-script.md](docs/demo-script.md)**
- 协议：[docs/spatial-bridge-protocol.md](docs/spatial-bridge-protocol.md)
- Spike 报告：[docs/spike-report.md](docs/spike-report.md)
- 技术评估：[docs/research/agent-cockpit-feasibility.md](docs/research/agent-cockpit-feasibility.md)
- 环境记录：[docs/environment.md](docs/environment.md)

## 安全

- 桥只监听本机/可信网段；DSH owner cookie 只留在桥进程内，绝不发送到头显；
- 头显只持有设备 token；账户信息只显示脱敏字段；
- 当前为 Spike/MVP 阶段：明文 WS + 固定 dev token，上线前替换为 wss + 配对 token。
