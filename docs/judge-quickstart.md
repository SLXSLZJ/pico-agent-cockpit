# PICO Agent 驾驶舱 — 评委 / 用户快速开始

> 用头显空间窗口管理多个 AI Agent：看状态、读输出、审批、查账户。  
> 仓库：<https://github.com/SLXSLZJ/pico-agent-cockpit>

---

## 路径 A：只看界面（30 秒，无需电脑）

1. 安装 `PicoAgentCockpit-0.1.0.apk`（PICO OS 6，侧载/开发者模式）；
2. 打开「Agent 驾驶舱」；
3. 首次启动选择「**开始体验演示**」——立即进入 **Agent 看板首页**：多 Agent 卡片、来源/状态筛选、钱包/设置入口；
4. 点击任意 Agent 卡片 → 右侧/前方打开**会话详情页**：待处理、发送指令、最近对话、用量；
   - 详情顶部直接显示「总 token / 缓存命中 / 成本（估算）」；
   - DSH 为实际累计；Claude/Codex 从本地日志解析并去重；未知模型只显示 token、不猜价格。
5. 「最近对话」支持「上一轮」翻页与右侧 DSH 风格轮次滑轨跳转历史对话；
6. Agent 完成一轮输出 / 进入待审批时，主窗下沿会弹出**空间通知卡**，点「查看」直接打开对应 Agent 的详情；看板右上角显示「通知 N」未读数；
7. 看板右上角「钱包」「设置」打开对应副窗；主窗始终是看板首页，不会被详情替换。

演示模式不连接任何电脑，也不会上传数据；用于先体验交互与视觉。

---

## 路径 B：连接真实 DSH（约 2 分钟）

**电脑要求**：Windows 10/11 x64；已安装并启动 DeepSeek Harness。桥会自动发现本机 DSH 端口（新版本可能随机，如 14640），无需手动填写。

1. 解压 `PicoAgentBridge-win64.zip`；
2. 双击 `StartBridge.bat`，保持窗口打开；
   - 防火墙弹窗选「允许」；
   - 窗口显示：`pair code : 1234` 与 `LAN : ws://192.168.x.x:8765/...`；
3. 头显与 PC 连**同一 Wi-Fi**；
4. 头显 App：首次引导选「**连接我的电脑**」（或设置 →「重新配对」）；
5. 点「**自动发现**」→ 选中出现的电脑 → 输入 PC 窗口里的 **4 位配对码** → 「配对并连接」；
6. 显示「已连接」后，主窗是**Agent 看板首页**：本机 DSH、Claude Code、Codex 的会话统一成卡片；
7. 点击卡片打开该 Agent 的**会话详情页**，在里面发送指令、审批、读完整 Markdown 输出，并查看该会话的 token/缓存/成本估算。
   - DSH 与 **Codex（实验）** 支持发送/审批/停止；Claude Code 仍只读。
   - Codex 需要本机 Codex CLI 已登录；首次发送会启动 `codex app-server`，可能要等几秒。

### 配对码规则
- 30 分钟有效，最多 8 次尝试，每次成功配对后自动轮换；
- 过期后桥窗口会**自动打印新的 4 位码**，无需重启；
- 设备 token 长期保存，以后启动自动连接，不需要再输入配对码。

### 没有 DSH / 自动发现失败
- 双击 `StartBridge-demo.bat`：桥用演示数据，头显配对方式相同；
- 自动发现失败时：连接页点「**模拟器 10.0.2.2**」（模拟器）或「**手动输入 IP**」；
  手动填写：Host=PC 局域网 IP、Port=8765、Token=dev-token；
- 模拟器内访问宿主机固定用 `10.0.2.2`。

---

## 路径 C：SSH 远程 DSH（可选，实验）

头显仍然连本机桥；本机桥再通过 SSH 连另一台电脑/服务器上的 DSH。适合「远端电脑不在同一 Wi-Fi，但开了 SSH」的场景。

1. 远端电脑：装好 DSH，开启 SSH Server（无需提前启动 DSH）；
2. 本机运行桥（把 `<...>` 换成实际值）：
   ```powershell
   .\PicoAgentBridge.exe --mode live --sources dsh --host 0.0.0.0 --port 8765 `
     --ssh <用户名>@<远程IP> --ssh-key <私钥路径> --ssh-start
   ```
   桥会自动在远端执行 `dsh web --no-open` 并读取启动 token；dsh 不在 PATH 时用 `--ssh-command "<完整路径>/dsh web --no-open"`。
   只连接已运行的 DSH：把 `--ssh-start` 换成 `--dsh-token "<远端启动 URL>"`。
3. 头显照常「连接我的电脑 → 自动发现 → 输入 PIN」；看板显示远端 DSH 会话。

首次连接会打印 SSH 主机指纹；核对后可加 `--ssh-fingerprint SHA256:...` 固定。完整说明见 [ssh-remote.md](ssh-remote.md)。

---

## 已验证环境

- PICO Emulator 6.1.0 / PICO OS 6；
- DSH `0.2.2-rc.1`（桥内置兼容门，其他 0.2.x 版本会标注「未逐版验证」并尝试运行）；
- App 与桥均为本地局域网通信，默认明文 `ws://` + 配对 device token，仅用于可信网络/比赛演示，请勿暴露到公网。

## 常见问题

| 现象 | 处理 |
|---|---|
| 自动发现不到电脑 | 确认同一 Wi-Fi；防火墙放行 UDP 8766 / TCP 8765；用「手动输入 IP」 |
| 配对码错误/过期 | 看 PC 桥窗口最后一行；过期会自动生成新码 |
| 显示「演示模式」 | 表示未连上桥：检查桥窗口是否在运行、IP/端口是否正确 |
| 桥提示 DSH 未连接 | 先启动 DeepSeek Harness；或使用 `StartBridge-demo.bat` |
| 安装 APK 失败 | 先卸载旧版本再安装；确保允许开发者模式/侧载 |

---

## 提交材料

- APK：`PicoAgentCockpit-0.1.0.apk`
- PC 桥：`PicoAgentBridge-win64.zip`
- 演示视频：3 分钟（12 月初真机录制）
- 源码与文档：GitHub 仓库
