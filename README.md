# QQ & WeChat Bridge

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/cover-dark.jpg">
  <img alt="QQ & WeChat Bridge" src="docs/images/cover-light.jpg" width="100%">
</picture>

在微信和 QQ 中与本机 Orca Bot 对话。两个渠道可以分别选择 Bot，也可以单独启动或停止。

QQ 使用腾讯 QQ 机器人开放平台接口，微信使用微信提供的 iLink Bot 接口。本插件由第三方独立开发，与 Orca 或腾讯无隶属关系。

「主聊天」沿用所选 Bot 的桌面对话。「独立会话」单独保存对话记录，切回后可继续之前的对话。

### School for Bots 分支的 QQ 群会话

打开插件面板中的「QQ 群会话与成员授权」，选择已配置群，设置「群会话模式」后点「保存群设置」。顶层的「私聊会话模式」只影响 QQ 主人私聊。未设置群模式的群默认按问题处理，升级不会启用已停用的群。

| 群会话模式 | 单独 @ 机器人 | 使用 QQ 的「回复」引用机器人回答 |
| --- | --- | --- |
| 按问题（默认） | 每次开启新问题 | 同一群的已授权成员都可接续原问题，即使期间另有人提问 |
| 按成员 | 同一成员在本群复用自己的会话 | 直接回复机器人给本人的回答可延续会话 |
| 按群 | 全体已授权成员共用群会话 | 继续同一个群会话 |

引用时可以不带 @。需 QQ 将消息投递给机器人并提供匹配的引用标识，建议开启全量群消息。仅匹配本群中本插件已确认发出的回答，每群保留最近 512 条发送记录，分段回答每段各占一条。重启后仍可匹配。旧版未记录的回答、切换模式或 Bot 前的回答、无法核实的引用都不会单独唤醒机器人。引用无法匹配时，显式 @ 仍按当前模式处理。

按问题和按成员模式不自动附带其他群消息。群成员授权规则与「/history」查询仍然有效。若要开始另一件事，请另发一条 @，不要引用旧回答。

### 可选的本机反馈策略

默认关闭。管理员可在插件的受保护数据目录配置 `support-profile.json`，将一个群和一个本机 Bot 绑定到本机审核过的 Python 策略。字段为 `group`、`bot`、`interpreter`（绝对路径）和 `digest`（脚本的 SHA-256）。请勿提交配置、凭据、缓存或私有策略。启用前核查脚本与解释器，它们以当前用户的权限运行。

可选字段 `allMemberGroups` 是允许全员问答的 QQ 群 openid 数组。这些群与 `group` 均使用同一个反馈策略和指定 Bot。只有完成配对、开启 QQ 群总开关、启用对应群并匹配 Bot 后，全员问答才生效。在「QQ 群会话与成员授权」可对指定群取消勾选「允许全群成员提问和引用追问」并保存，恢复逐人授权。没有配置此字段的群沿用原授权规则。

全员问答只处理 @ 和可定位的引用，普通消息不归档。成员无需加入授权名单即可发起提问和反馈，也不会因此获得私聊或管理权限。撤销单独授权不影响全员问答。部署前核查模型的工具权限和反馈策略的外部写入范围。

策略路径为数据目录下的 `sfb-support/policy.py`。通过标准输入输出传递 JSON。第一轮接收脱敏提问和事件摘要，返回直接答复或模型提示与校验键。第二轮接收同一提问和模型建议，仅返回经策略处理的答复。群消息不能指定解释器和脚本。策略群禁用附件、历史查询与群管理命令，保留 /status。脚本校验不通过时暂停业务处理。升级或修改策略时应重新核对摘要并重启插件。

以下面板截图使用示例数据。

| 浅色 · 微信和 QQ 分别连接不同 Bot，使用主聊天和独立会话 | 深色 · QQ 已连接，等待个人配对 |
| --- | --- |
| ![浅色面板，微信连接笔记助手并使用主聊天，QQ 连接社群助手并使用独立会话](docs/images/panel-connected-light.png) | ![深色面板，QQ 已连接，显示生成 QQ 配对码按钮](docs/images/panel-qq-pairing-dark.png) |

## 核心能力

- 支持 **Linux、Windows 和 macOS** 版 Orca，已在 Ubuntu 22.04 和 Windows 11 上测试。
- 微信和 QQ 可**分别绑定 Orca Bot**。安装本机命令并开启发送权限后，Orca Bot、Agent 或本机脚本可向已配对联系人主动发送消息。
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

## 主动发送命令

从旧版升级时，0.3.0 使用新的本机命令及状态目录，旧状态会保留，但不会自动迁移。升级后需在面板重新安装本机命令，并更新脚本中的命令和附件路径；如新面板未显示原绑定，需重新绑定渠道。

命令行工具需要 Node.js 22.18 或更高版本。打开插件面板的「主动发送命令」区，点击「安装本机命令」才会安装。Linux 和 macOS 的入口为 `~/.local/bin/orca-qq-wechat-bridge`，配套文件位于 `~/.local/share/orca-qq-wechat-bridge`。可在同一区域卸载；卸载会保留用户修改过的文件和插件状态。Windows 命令见 [Windows 使用说明](WINDOWS.md)。

```bash
~/.local/bin/orca-qq-wechat-bridge health
~/.local/bin/orca-qq-wechat-bridge status
```

在目标渠道开启「允许本机命令向已配对联系人发送」后，Orca Bot、Agent 或本机脚本可调用本机命令，主动发送文本或附带本机文件。

```bash
~/.local/bin/orca-qq-wechat-bridge send weixin owner --text '周报已生成'
~/.local/bin/orca-qq-wechat-bridge send qq owner --text-file ./message.md --file "$HOME/.local/state/orca-qq-wechat-bridge/outbox/example.png" --wait 2000
~/.local/bin/orca-qq-wechat-bridge receipt qq '<job-id>'
```

`--text` 和 `--text-file` 二选一，值为 `-` 时从标准输入读取。发送命令默认等待 5 秒，使用 `--no-wait` 可立即返回。用返回的任务 ID 查询回执。状态为 `uncertain` 时，先核对收件情况再决定是否补发。

QQ 代发使用最近一条有效的已配对私聊消息。插件将回复窗口设为 55 分钟，每条私聊消息最多回复 4 次。

出站附件须先放到面板显示的 `outbox` 目录中（Linux/macOS 默认为 `~/.local/state/orca-qq-wechat-bridge/outbox`，Windows 默认为 `%LOCALAPPDATA%\OrcaQQWeChatBridge\outbox`）。调用本机命令主动发送时，用 `--file` 指定附件；Bot 在桥接会话中回复时，用 `[IM_FILE:/绝对路径]` 标注附件。两种方式都只接受该目录中的文件。附件须为当前用户拥有的普通文件。微信单个文件上限为 20 MiB，QQ 默认为 3,700,000 字节。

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
