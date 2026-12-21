# Windows 使用说明

本机命令需要 Node.js 22.18 或更高版本。在插件面板的「主动发送命令」区点击「安装本机命令」，入口会写入当前用户的 `%LOCALAPPDATA%\OrcaQQWeChatBridge\orca-qq-wechat-bridge.cmd`。点击「卸载本机命令」会保留状态和用户文件。Orca Bot、Agent 或本机脚本通过本机命令发送附件时，先将文件放在该目录下的 `outbox` 中，再使用 `--file` 指定文件。附件须归当前 Windows 用户所有；如果文件由管理员权限的进程创建、所有者是 Administrators 组，需以当前用户的普通进程重新创建文件。

插件已包含运行依赖。通过 Orca 的开发插件入口加载源码目录，核对权限后批准运行。

在右侧栏完成[渠道绑定](README.md#安装与连接)后，可在 PowerShell 中检查插件状态。

```powershell
& "$env:LOCALAPPDATA\OrcaQQWeChatBridge\orca-qq-wechat-bridge.cmd" health
& "$env:LOCALAPPDATA\OrcaQQWeChatBridge\orca-qq-wechat-bridge.cmd" status
```

如需清除本机数据，先停止渠道、解除绑定并卸载插件。删除上述目录会同时删除本机命令和状态文件。
