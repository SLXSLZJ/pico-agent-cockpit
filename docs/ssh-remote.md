# SSH 远程 DSH（实验功能）

头显仍然连本机桥；桥再通过 SSH 隧道访问另一台电脑上的 DSH。
适合「电脑/服务器不在同一 Wi-Fi，但开了 SSH」的场景。

```
头显 ──局域网──> 本机桥 ──SSH 隧道──> 远程电脑 127.0.0.1:10039 (DSH)
```

## 三步开始（推荐：桥自动启动远端 DSH）

### 1. 远程电脑：只需装好 DSH、开 SSH

远程电脑需要：
- 已安装 DSH（`npm i -g @deepseek-ai/dsh`，或桌面版自带的 CLI）；
- 已开启 SSH Server（Windows「可选功能 → OpenSSH 服务器」，或 Linux `sshd`）；
- 防火墙允许 SSH 端口（默认 22）。

不需要提前启动 DSH，也不需要手动复制 token。

### 2. 本机桥：一条命令

把 `<...>` 换成实际值：

```powershell
.\PicoAgentBridge.exe --mode live --sources dsh --host 0.0.0.0 --port 8765 `
  --ssh <用户名>@<远程IP> `
  --ssh-key <私钥路径> `
  --ssh-start
```

- `--ssh-start` 会在远端执行 `dsh web --no-open`，并自动读取启动 token；
- dsh 不在远端 PATH 时，用完整路径：
  ```powershell
  --ssh-command "/home/me/.local/bin/dsh web --no-open"
  ```
- 密码登录：省略 `--ssh-key`，先设置 `PICO_SSH_PASSWORD` 环境变量；
- 首次连接桥会打印远端 SSH 主机指纹，核对后下次可加：
  ```powershell
  --ssh-fingerprint SHA256:xxxxxxxx
  ```
- 远程 DSH 端口不是 10039 时加 `--ssh-remote-port <端口>`。

启动成功会看到：

```text
SSH       : me@192.168.1.20:22 -> 127.0.0.1:10039 (tunnel 127.0.0.1:xxxxx)
SSH host  : SHA256:...
SSH start : managed
pair code : 1234
```

### 3. 头显：和本地桥完全一样配对

头显 App →「连接我的电脑」→ 自动发现 → 输入桥窗口的 4 位配对码。
**远程/本机模式对头显没有区别**；看板会显示远程 DSH 的会话。

### 只连接已运行的 DSH（不托管）

远端已经自己启动了 DSH 时，去掉 `--ssh-start`，改为传启动 URL：

```powershell
.\PicoAgentBridge.exe ... --ssh me@192.168.1.20 --ssh-key <key> --dsh-token "<远端启动 URL>"
```

启动 URL 形如 `http://127.0.0.1:10039/?token=...`；token 只存在桥内存，不落盘。

## 常见问题

| 现象 | 处理 |
|---|---|
| `SSH authentication required` | 需要 `--ssh-key` 或 `PICO_SSH_PASSWORD` |
| `SSH connection failed` | 检查主机 IP/端口、SSH 是否启动、防火墙；可先用 `ssh user@host` 验证 |
| `Host denied (verification failed)` | 核对 `--ssh-fingerprint`；第一次可先不传，按桥打印的指纹核对 |
| `remote DSH requires --dsh-token` | 改用 `--ssh-start`，或把远端 DSH 启动 URL 传给 `--dsh-token` |
| `remote DSH did not print a launch URL` | 远端命令没找到 dsh：用 `--ssh-command "<完整路径>/dsh web --no-open"`，或改成只连接模式 |
| 401 / token invalid | 远端 DSH 重启过；托管模式请重启桥重新获取 token |
| 头显连不上桥 | 头显与**本机桥**需同一 Wi-Fi；远程 DSH 的网络不影响头显 |
| SSH 断开 | 桥会自动重连（1s/2s/4s…最多 15s）；看板通常无需重启，恢复后自动继续 |

## 已验证

- 本地 SSH 服务 + 真实 DSH：SSH 隧道、主机指纹校验、错误指纹拒绝均通过；
- 桥单文件 exe 托管启动：`[ssh] remote DSH started; launch token acquired` → `SSH start : managed`；
- 通过隧道读到 **239 个真实 DSH 会话**，`/health.ssh.managed=true`；
- 断线重连：杀掉 SSH 服务 → 桥自动重试 → SSH 恢复后隧道继续可用（本地端口不变）。

**待真实双机验证**：Windows OpenSSH / Linux sshd、真实密钥/密码、跨网段防火墙；这些场景要在你第二台机器上跑一遍。

## 限制

- 托管模式会通过 SSH 启动远端 DSH；SSH 断开后远端 DSH 可能被终止，桥会重连隧道但**不会自动重启远端 DSH**（重启桥即可重新托管启动）。
- 只有 `--ssh-start` / `--ssh-command` 会自动启动；传了 `--dsh-token` 时按“只连接”处理。
- 远程桥只支持 DSH 会话；Claude Code/Codex 仍是本机文件源。
- 这是实验功能；正式比赛仍建议本机 DSH + 局域网配对。
- 头显到桥仍是明文 `ws://`，只应运行在可信局域网。
- SSH 断线期间新请求会短暂排队（最多 10 秒）；进行中的请求可能失败一次。

## 安全

- SSH 密码优先放 `PICO_SSH_PASSWORD` 环境变量，不建议写在命令行；
- 首次连接务必核对主机指纹；
- 远程 DSH 的 launch token 只存在桥内存，不落盘、不打印；
- 不要将桥的 8765/8766 端口暴露到公网。
