# QQ_bot/Client

这里放置各类 QQ 协议端客户端的本体文件（与超级海鸥核心代码隔离；二进制文件不随本仓库分发，请自行下载放入对应目录）。

## NeroNet（OneBot 11 · 当前默认启用，自动多开）

- 放置目录：`QQ_bot/Client/NeroNet/`（需包含 `Start-NeroNet.ps1`、`Stop-NeroNet.ps1` 及运行文件）。
- 兼容层：`QQ_bot/CompatibilityLayer/NeroNet.ts`（`ENABLED = true`）。
- 特性：自动扫描本机已登录的桌面 QQ 进程（支持官方多开），为每个 QQ 分配独立数据目录 `accounts/neronet-homes/<slot>/` 与互不冲突的 WS / WebUI / HTTP / Health 端口，自动接入超级海鸥连接池。

## 其他可选兼容层（默认禁用）

如需切换或启用其他协议端，将 `QQ_bot/CompatibilityLayer/` 下对应文件顶部的 `ENABLED` 改为 `true`，并把客户端放到本目录对应子文件夹即可：

- **Yogurt（Milky 1.3）**：`QQ_bot/Client/Yogurt/yogurt.exe`
- **NapCat**：通过 `config.json` 的 `napcat.shellPath` / `napcat.qqPath` 指定路径
- **NeroNetDocker**：容器化部署接入
