# QQ & WeChat Bridge (Unofficial)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/cover-dark.jpg">
  <img alt="QQ & WeChat Bridge" src="docs/images/cover-light.jpg" width="100%">
</picture>

在微信和 QQ 中与本机 Orca Bot 对话。两个渠道可以分别选择 Bot，也可以单独启动或停止。这是连接微信 iLink 和 QQ Bot 的非官方第三方插件，与 Orca 或腾讯无隶属关系，也未获其背书。

「主聊天」沿用所选 Bot 的桌面对话。「独立会话」单独保存对话记录，切回后可继续之前的对话。

以下面板截图使用示例数据。

| 浅色 · 微信和 QQ 分别连接不同 Bot，使用主聊天和独立会话 | 深色 · QQ 已连接，等待个人配对 |
| --- | --- |
| ![浅色面板，微信连接笔记助手并使用主聊天，QQ 连接社群助手并使用独立会话](docs/images/panel-connected-light.png) | ![深色面板，QQ 已连接，显示生成 QQ 配对码按钮](docs/images/panel-qq-pairing-dark.png) |

## 核心能力

- 支持 **Linux、Windows 和 macOS** 版 Orca，已在 Ubuntu 22.04 和 Windows 11 上测试。
- 微信和 QQ 可**分别绑定 Orca Bot**。开启本机发送权限后，Bot 可按需选择已配对的渠道主动发送消息。
- 每个渠道都可接入 **Bot 主会话**，延续桌面端的对话，也可使用**独立会话**，分开保留上下文。
- 微信和 QQ 均支持**扫码绑定**，QQ 也可手动填写 AppID 和 AppSecret。

## 安装与连接

插件已包含运行依赖，无需执行 `npm ci` 或构建。在 Orca 中加载本目录（或从仓库安装），核对来源和权限后批准运行。

```bash
orca-ide plugin dev load . --environment local --json
```

打开 Orca 右侧栏，在对应渠道选择 Bot 和会话模式。

- **微信**：用手机微信扫码确认。面板提示输入验证码时，填写手机上显示的验证码。绑定并选定 Bot 后自动连接。
- **QQ**：用手机 QQ 扫码选择机器人，或手动填写 AppID 和 AppSecret。绑定并选定 Bot 后自动连接，连接后点击「生成 QQ 配对码」。在 5 分钟内私聊机器人，发送面板显示的完整 `/pair <code>` 指令。

绑定、重新扫码、选择 Bot 或点击「启动」会开启对应渠道的自动连接设置；点击「停止」或关闭自动连接设置会持久暂停连接。暂时无法解锁密钥环等启动故障会以 5 秒至 60 秒的退避间隔重试；登录过期或确认凭据缺失时停止重试，需要重新绑定。运行中的连接由渠道自身处理网络重连。

插件设置中可分别开启微信和 QQ 的自动连接。QQ 停止且未配对时可切换沙箱环境。

桥接使用本机公开的 Orca CLI。请确保安装了支持 `bot list`、`bot chats` 和 `agent launch/send/wait/read` 的 `orca-ide` 或 `orca`；若 Orca 进程的 PATH 找不到它，可在启动 Orca 前将 `ORCA_CLI_COMMAND` 设为 CLI 可执行文件路径。桥接在一轮成功完成后才转发回复；如果 Orca 无法确认该轮、回复缺少请求标记，或插件重启前未能保存发送回执，该消息不会转发或自动重发。

## 本机命令

从旧版升级时，0.3.0 使用新的本机命令及状态目录，旧状态会保留，但不会自动迁移。请在面板重新安装本机命令，更新脚本中的命令和附件路径；如新面板未显示原绑定，请重新绑定渠道。

命令行工具需要 Node.js 22.18 或更高版本。打开插件面板的「本机命令」区，点击「安装本机命令」才会安装。Linux 和 macOS 的入口为 `~/.local/bin/orca-qq-wechat-bridge`，配套文件位于 `~/.local/share/orca-qq-wechat-bridge`。可在同一区域卸载；卸载会保留用户修改过的文件和插件状态。Windows 命令见 [Windows 使用说明](WINDOWS.md)。

```bash
~/.local/bin/orca-qq-wechat-bridge health
~/.local/bin/orca-qq-wechat-bridge status
```

在目标频道开启「允许本机命令向已配对联系人发送」后，CLI 可以代发文本或附带的本机文件。

```bash
~/.local/bin/orca-qq-wechat-bridge send weixin owner --text '周报已生成'
~/.local/bin/orca-qq-wechat-bridge send qq owner --text-file ./message.md --file "$HOME/.local/state/orca-qq-wechat-bridge/outbox/example.png" --wait 2000
~/.local/bin/orca-qq-wechat-bridge receipt qq '<job-id>'
```

`--text` 和 `--text-file` 二选一，值为 `-` 时从标准输入读取。发送命令默认等待 5 秒，使用 `--no-wait` 可立即返回。用返回的任务 ID 查询回执。状态为 `uncertain` 时，先核对收件情况再决定是否补发。

QQ 代发使用最近一条有效的已配对私聊消息。插件将回复窗口设为 55 分钟，每条私聊消息最多回复 4 次。

出站附件须先放到面板显示的 `outbox` 目录中（Linux/macOS 默认为 `~/.local/state/orca-qq-wechat-bridge/outbox`，Windows 默认为 `%LOCALAPPDATA%\OrcaQQWeChatBridge\outbox`）。终端的 `--file` 和 Bot 的 `[IM_FILE:/绝对路径]` 都只接受该目录中的文件。附件须为当前用户拥有的普通文件。微信单个文件上限为 20 MiB，QQ 默认为 3,700,000 字节。

## 开发

在项目根目录运行以下命令。`orca-ide plugin types .` 会在 `.orca/types` 中生成类型定义。

```bash
npm ci
npm run build:runtime
orca-ide plugin types .
npm run typecheck
npm test
orca-ide plugin validate .
```

迁移前的私有 RPC 实现仅归档在 [archive/bot-runtime-private-rpc.ts](archive/bot-runtime-private-rpc.ts)，不参与编译。

## 许可证

项目使用 MIT 许可证，见 [LICENSE](LICENSE)。第三方组件及其许可证见 [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES)。运行时依赖已随插件打包。
