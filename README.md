# QQ & WeChat Bridge

在微信和 QQ 里与 Orca Bot 对话，也可以让 Bot 主动向你发送消息。

## 核心能力

- 支持 **Linux、Windows 和 macOS** 版 Orca，已在 Ubuntu 22.04 和 Windows 11 上测试。
- 微信和 QQ 可**分别绑定 Orca Bot**。开启本机发送权限后，Bot 可按需选择已配对的渠道主动发送消息。
- 每个渠道都可接入 **Bot 主会话**，延续桌面端的对话，也可使用**独立会话**，分开保留上下文。
- 微信和 QQ 均支持**扫码绑定**，QQ 也可手动填写 AppID 和 AppSecret。

## 安装与首次连接

在 Orca 插件管理界面搜索并安装 **QQ & WeChat Bridge**，按提示授权插件所需权限。安装后打开右侧栏面板，在微信和 QQ 卡片中分别选择目标 Bot 和会话模式。

微信扫码后选择 Bot 并点击「启动」。QQ 可扫码或填写 AppID 和 AppSecret，扫码选择机器人并确认后，回到面板点击「启动」，再按面板提示完成私聊配对。QQ 群聊还需先在插件设置中启用全局开关，并在面板逐个授权群及成员。

在插件设置中可控制微信和 QQ 是否随 Orca 启动自动连接、QQ 群聊全局开关及 QQ 沙箱环境。沙箱环境只能在 QQ 停止且未配对时修改。

## 安装和使用本机命令

插件获批后，worker 首次启动会自动安装 `~/.local/bin/orca-im-bridge`，并把 CLI 文件复制到 `~/.local/share/orca-im-plugin`。后续启动会补齐缺失文件，并在版本或插件位置变化时更新有差异的文件。遇到同名的外部文件、符号链接或写入权限问题，面板和插件日志会提示，微信与 QQ 照常启动。也可在当前插件目录手动运行 `./bin/install-wrapper`。CLI 需要 Node 22.18 或以上。若当前 PATH 已包含 `~/.local/bin`，也可直接运行 `orca-im-bridge`。

```bash
~/.local/bin/orca-im-bridge health
~/.local/bin/orca-im-bridge status
```

在目标频道开启「允许本机命令向已配对联系人发送」后，CLI 可以代发文本或附带的本机文件。

```bash
~/.local/bin/orca-im-bridge send weixin owner --text '测试推送'
~/.local/bin/orca-im-bridge send qq owner --text-file ./message.md --file ./example.png --wait 2000
printf '# 周报\n\n- 第一项\n' | ~/.local/bin/orca-im-bridge send weixin owner --text - --no-wait
~/.local/bin/orca-im-bridge receipt qq '<job-id>'
```

`--text` 和 `--text-file` 二选一。两者都接受 `-` 从标准输入读取 UTF-8，并保留 Markdown 换行。发送只入队一次，默认最多等待 5000 毫秒，查到 `sent`、`failed` 或 `uncertain` 就返回状态和原任务 ID。超时会正常返回最新的 `queued` 或 `sending`，可用同一 ID 继续查询 `receipt`。用 `--wait <毫秒>` 自定义等待时间，或用 `--no-wait`、`--wait 0` 立即返回。

Socket 和状态文件位于 `~/.local/state/orca-im-plugin/`，目录只允许当前用户访问，socket 和状态文件权限为 `0600`。每个本机用户运行一个 worker 实例。CLI 不持有平台凭据，接受的目标别名只有 `owner`。关闭允许代发后，尚未发送的主动任务会失败。

QQ 代发使用最近一条有效的已配对私聊消息作为被动回复锚点。Bot 的正常回复保留各自的原始入站锚点。窗口是 55 分钟，每个消息 ID 最多四次，`msg_seq` 在发请求前持久化。QQ 是否具备独立主动发送资格需按账号另验，此实现只发有有效被动锚点的消息。若 QQ POST 的结果在断电、重载或连接中断后无法确认，任务记录为 `uncertain`，避免重放。请核对手机收件再决定是否补发。

上传文件需是当前用户拥有的普通文件。微信附件上限为 20 MiB。QQ 上传默认 3,700,000 字节，可在 `src/channels/qq/media.ts` 内调整，须为 JSON/Base64 留出空间。收到的媒体仅从既定平台主机下载，保存在 worker 私有目录，完成本轮后清理。Bot 可用 `[IM_FILE:/绝对路径]` 在回复中附加文件。两路各有最多 64 项的持久队列，其中入站项在事务中为将来的回信保留一个位置。

## QQ 群聊

QQ 群聊需同时启用全局设置和单群授权。插件仅将 QQ 平台标记为提及机器人的群消息交给 Bot。获授权成员的普通群消息可供本群历史查询，归档最多保留 128 条文本摘录和附件名称。可在群聊中使用 `/history [条数或时长]` 查询，例如 `/history 2h`。群 owner 和成员授权可在面板管理，授权仅作用于对应群。

## 平台与凭据

- Linux 保留 `~/.local/state/orca-im-plugin`。系统密钥环不可用时，新凭据可回退到同目录下的 `credentials`，子目录为 `0700`，每个凭据独立文件为 `0600`。原来只在密钥环里的凭据需要解锁。系统密钥环恢复后，在面板点「刷新 Bot 列表」或重启插件，会尝试迁移，确认新值可读后删除副本。凭据不写入普通状态。
- macOS 保留上述 Unix 路径和安装入口。Runtime 支持系统和用户的 `Applications/Orca.app`。Unix socket 路径过长时使用短私有目录。macOS 尚未实机验证。
- Windows 使用 `%LOCALAPPDATA%\OrcaIMBridge`，状态目录归当前用户 SID 所有，启用私有 ACL。CLI 通过随机命名管道及目录内的临时凭证认证。该平台依赖 Orca 系统密钥环。安装和卸载见 [Windows 测试说明](WINDOWS.md)。
