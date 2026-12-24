## 桌面版 v0.1.7 更新（Windows / Linux）

修复设置页 Cloudflare 隧道的交互问题：点击「重新连接隧道」会清空尚未保存的 Token、切换到其他页面后未保存内容丢失，以及启用隧道时无法保存 / 首次连接长时间不显示公网地址或错误。**Windows 与 Linux 共用同一份源码，两端同时生效**，由 GitHub Actions 在 `windows-latest` 与 `ubuntu-latest` 同时构建并发布。

### 1. 重新连接隧道不再清空未保存的 Token（`renderer/app.js`）

**现象**：在设置页粘贴隧道 Token 后直接点击「重新连接隧道」，输入框被清空，其他未保存的设置项也被重置；切到其他页面再回到设置页，未保存内容同样消失。

**根因**：按钮触发后端重连后返回最新 `bootstrap`，页面按已保存配置整页重绘，尚未保存的表单值被覆盖；此前离开设置页时也会清空临时草稿。

**修复**：新增设置表单草稿 `S.settingsDraft`，监听所有 `cfg-*` 字段的输入与变更并实时记录当前表单；渲染设置页时以草稿覆盖已保存配置。草稿在切换到其他页面时保留，仅在「保存设置」成功、「放弃修改并重新载入」或「保存并重新连接隧道」保存成功后清空。

### 2. 「保存并重新连接隧道」先保存当前表单（`renderer/app.js`）

设置页按钮改为「保存并重新连接隧道」：点击时先比较当前表单与已保存配置，若隧道相关字段（开关、Token、连接数、协议、cloudflared 路径）有改动，则先校验 Token 格式并调用 `updateConfig` 保存，再按新配置启动 / 重启隧道；Token 为空或格式无效时直接提示，不再使用旧配置静默重连。未改动时仍直接请求重连。

### 3. 设置页隧道状态实时刷新（`renderer/app.js`）

设置页此前不参与轮询重绘，即使隧道已连接成功或报错，页面仍停留在「正在连接」「等待分配…」。现在轮询会比较隧道指纹（阶段、连接数、主机名、错误、最近消息、运行状态、cloudflared 路径与版本等），发生变化时自动重绘设置页；未保存输入由草稿保护，正在编辑输入框时仍不打断。

### 4. 状态提示与 cloudflared 错误日志（`renderer/app.js` / `services/tunnel.js`）

- cloudflared 已连上 Cloudflare 但隧道未配置 Public Hostname 时，不再一直显示「等待分配…」，而是提示到 Zero Trust 控制台为该隧道添加指向本机网关的公网主机名。
- cloudflared 的 `ERR` / `error` 输出去重后写入运行日志（`Tunnel` 分类），并显示在隧道卡片的「错误」行。

### 5. 测试与验证

- UI 冒烟（`src/main/main.js`）新增断言：`tunnelDraftSurvivesNav`（切页保留草稿）、`tunnelTokenKept`（重连后 Token 保留）、`tunnelReconnectSaves`（重连前保存当前表单）。
- 本机 `npm test` 全部通过（content-digest 9 条、local-server、controller 184 条、browser-login 25 条、session-rotate 54 条、shared-key-refresh 109 条断言）；`npm run smoke` 通过，三项新断言均为 `true`。
- 已在本机安装版上通过隔离数据目录实测：输入测试 Token 后点击「保存并重新连接隧道」，Token 与其他未保存项保留，配置成功落盘，设置页自动从「正在连接」更新为 cloudflared 的实时错误。

### 6. 产物

- `GGGateway_JiQi.Setup.0.1.7.exe`：Windows 安装版（NSIS，内置 `cloudflared.exe`）
- `GGGateway_JiQi.0.1.7.exe`：Windows 便携版（内置 `cloudflared.exe`）
- `GGGateway_JiQi-0.1.7-x86_64.AppImage`：Linux 便携版
- `gggateway-jiqi_0.1.7_amd64.deb`：Linux 安装包（Debian / Ubuntu）
- `GGGateway-JiQi-Desktop-v0.1.7-source.zip`：桌面版源码（Windows / Linux 共用）
- `GGGateway-Desktop-linux-src-v0.1.7.tar.gz`：Linux 源码包（`npm install && npm run dist:linux` 自行构建）

> 如果暂时不想重装：关闭应用后，用新包里的 `app.asar` 覆盖安装目录 `resources/app.asar` 即可（Windows 默认在 `%LOCALAPPDATA%\Programs\GGGateway_JiQi\resources\` 或自定义安装目录如 `D:\edge下载\GGGateway_JiQi\resources\`），重新打开后界面版本号应显示 **v0.1.7**。
