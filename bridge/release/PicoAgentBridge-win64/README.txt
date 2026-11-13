PICO Agent Bridge (Windows x64)
================================

一个免安装的 PC 端桥程序：把本机 DSH、Claude Code、Codex 的会话状态
推送到 PICO 头显里的「Agent 驾驶舱」。
也支持 SSH 远程 DSH：头显连本机桥，桥通过 SSH 连另一台电脑上的 DSH。

系统要求
--------
- Windows 10/11 x64
- 与头显连接同一个 Wi-Fi / 局域网（不要用访客网络）
- 如果想看真实 DSH 会话：本机已安装并启动 DeepSeek Harness（默认 127.0.0.1:10039）
- SSH 远程模式：远端电脑开启 SSH Server，且 DSH 已在运行

快速开始（评委 / 真机）
----------------------
1. 双击 StartBridge.bat，保持窗口不要关闭；
   - 首次运行时 Windows 防火墙弹窗请选择「允许访问」（专用/专用网络都勾选）。
2. 窗口会打印：
     配对码 : 4821
     LAN    : ws://192.168.1.23:8765/...
3. 头显打开「Agent 驾驶舱」→ 首次引导选「连接我的电脑」（或设置里「重新配对」）：
   - 点「自动发现」应看到本机名称；
   - 选中本机，输入 PC 窗口里的 4 位配对码，点「配对并连接」；
   - 成功后 App 自动记住设备，下次直接连接。
4. 如果自动发现不到（防火墙/不同网段/模拟器）：
   - 点「模拟器 10.0.2.2」或「手动输入 IP」；
   - Host 填 PC 的局域网 IP、Port 8765、Token dev-token，保存并重连。

没有 DSH 时
-----------
双击 StartBridge-demo.bat，桥会用内置演示数据；头显连接方式同上。

连接另一台电脑（SSH，可选）
--------------------------
不需要头显与远端电脑在同一 Wi-Fi：头显仍连本机桥，桥通过 SSH 访问远端 DSH。

最简（推荐）：
1. 远端电脑已安装 DSH，并开启 SSH Server；
2. 编辑 StartBridge-ssh.example.bat 里的 SSH 目标与私钥路径，双击运行；
   - 桥会自动在远端执行 `dsh web --no-open` 并读取启动 token；
   - dsh 不在 PATH 时，把 --ssh-start 换成 --ssh-command "<完整路径>/dsh web --no-open"；
3. 头显照常「连接我的电脑 → 自动发现 → 输入配对码」，看板显示远端 DSH 会话。

只连接已运行的 DSH：去掉 --ssh-start，加 --dsh-token "<远端启动 URL>"。
首次连接会打印 SSH 主机指纹，核对后可在命令里加 --ssh-fingerprint 固定。
完整说明：ssh-remote.md（仓库内）。

常见问题
--------
- 连不上：确认头显和 PC 在同一网段；PC 防火墙放行 8765（TCP）；桥窗口没有被关。
- 想知道 PC IP：cmd 里执行 ipconfig，看「IPv4 地址」。
- 停止桥：在窗口里按 Ctrl+C。
- 兼容性：桥启动时会打印 DSH 版本；如版本未测试会提示，可先运行：
    PicoAgentBridge.exe --self-test

安全提示
--------
- 默认只面向可信局域网，请勿把 8765 端口暴露到公网。
- token 可在 bat 文件里修改；后续版本会改为配对码。
