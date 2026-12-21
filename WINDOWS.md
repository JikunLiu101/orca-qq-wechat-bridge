# Windows 使用说明

本插件支持 Windows 上的 Orca。请从 Orca 插件管理界面安装并授权 QQ & WeChat Bridge，然后打开右侧栏完成微信或 QQ 绑定。

微信扫码后选择 Bot 并点击「启动」。QQ 可扫码或手动填写 AppID 和 AppSecret。QQ 扫码选择机器人并确认后，也需要回到面板点击「启动」，然后按提示完成私聊配对。

QQ 群聊需在插件设置中启用全局开关，并在面板单独授权群和成员。沙箱环境仅能在 QQ 停止且未配对时切换。

插件会安装用户级命令，可在 PowerShell 中检查状态：

```powershell
& "$env:LOCALAPPDATA\OrcaIMBridge\orca-im-bridge.cmd" health
& "$env:LOCALAPPDATA\OrcaIMBridge\orca-im-bridge.cmd" status
```

Windows 状态与命令文件存放在当前用户的 `%LOCALAPPDATA%\OrcaIMBridge`。卸载插件不会自动删除这些数据。确认不再需要绑定、归档、队列或命令后，才手动删除该目录。
