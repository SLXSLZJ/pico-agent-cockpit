# DSH Remote 传输（实验）

目标：让桥通过 [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 的
端到端加密 Relay/P2P 通道连接远端 DSH，不需要 SSH 或公网端口。

## 当前状态（第一阶段：登录与发现）

已完成一个独立的 Node CLI 原型，用来验证 Remote 账号/设备/主机/工作区/会话读取：

```powershell
cd bridge
npm install
npm run remote:login          # 默认知乎扫码登录，会打印授权链接
npm run remote:list           # 列出远端在线主机
node bin/remote-login.js workspaces --host <hostId>
node bin/remote-login.js sessions --host <hostId> --workspace <workspaceId>
```

- Remote 账号登录通过浏览器/扫码完成，不需要输入密码；
- 设备身份与 Remote 凭据保存在 `~/.pico-space-bridge/remote-client/`；
- 一个桥设备身份长期复用，后续启动不需要重复登录；
- 可读取 Remote 主机的 Harness 工作区和会话。

## 为什么先做这一步

`ds-harness-remote` 的 Agent 工具（`remote_*`）只对 DSH Agent 开放，不是给外部 App 的 API。
本原型直接使用它公开的 `ClientModeRuntime` 建立 Remote 连接，再用 `remote_list_*` /
`remote_read_session` 等会话工具读取远端数据，验证：

1. Remote 账号登录/设备身份可用；
2. Relay/NAT 穿透可达远端 Host；
3. 能拿到远端 Host 的 workspace/session 数据；
4. 后续可以把它包装成桥的 `RemoteDshSource`，映射到 Agent 看板。

## 已知限制

- **当前尚未接入头显看板**：只是 CLI 登录/发现原型；
- Remote 工具层主要支持 list/read/create/send/interrupt，**审批/提问事件**尚未验证能否通过该路径获得；
- 没有本地 Agent 事件流，完成通知需要后续轮询或扩展 Remote 客户端能力；
- 需要 Remote 账号，并且远端 DSH 已安装 `ds-harness-remote` Host 插件、登录同一账号；
- exe 暂不内置 Remote 依赖（体积/打包待定）；先用 Node 版桥/CLI。

## 安全

- Remote 使用 Noise E2E + 账号/设备授权；桥只保存本机设备身份与 token；
- 首次登录必须在浏览器确认；
- 不要把 `~/.pico-space-bridge/remote-client/` 分享给他人；
- 头显到桥仍是局域网明文 WS，Remote 只解决桥到远端 DSH 这一段。

## 下一步

1. 用真实 Remote 账号完成扫码登录，验证主机/工作区/会话读取；
2. 把 Remote 客户端包装成桥的 `RemoteDshSource`，映射为 Agent 卡片（只读优先）；
3. 验证 send/interrupt 与审批事件，再决定是否替代 SSH 方案。
