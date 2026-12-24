# GGGateway_JiQi

> **iOS / iPadOS / Android 本地 Google AI Studio API 网关 · 改版**
>
> 在 [GGGateway](https://github.com/GoldenglowMeow/GGGateway) 的基础上，经原作者授权修改。
> 保留原版的全部网关能力，重点新增 **分享 Key（分 Key）**、**模型名称自定义**、**自定义主题** 与 **响应补发**。

`iOS / iPadOS 17+`　`Android 10+`　`OpenAI / Gemini 双协议`　`改版 v0.1.9`　`GNU AGPL-3.0`

---

## 项目简介

GGGateway_JiQi 把手机或平板本机的 Google AI Studio 网页登录态转换为标准的 **OpenAI / Gemini** 接口，可本机、局域网或通过 Cloudflare Tunnel 公网调用。

本改版同时支持 **iOS / iPadOS（iPhone & iPad 全适配）** 与 **Android**，当前版本为 **Android v0.1.9 / iOS v0.1.3**（Android / iOS 功能均已对齐原版 v0.2.4）。
- **iPhone**：原生底部标签栏（`TabView`）紧凑布局。
- **iPad**：自适应侧边栏分栏导航（`NavigationSplitView`）、概览与模型目录双列卡片网格、支持分屏（Split View / Slide Over）与全方向旋转。

---

## 改版新增功能

### 1. 分享 Key（分 Key）

入口：**设置 → Key**

用于把网关接口分享给朋友或多个客户端使用，而不必交出管理员 API Key。

- **多 Key 管理**：可创建多个分享 Key，独立设置名称、启停状态和权限；可复制、重新生成、重置已使用次数或删除。
- **Key 格式**：自动生成的前缀为 `JiQi-`，固定 32 位随机字符。
- **总量控制**：可设置总调用次数或不限次数。**只有成功完成的请求才扣 1 次，失败或取消不扣次数**；并发下也不会超发。
- **有效期**：永久有效，或设置到期时间（提供 1 小时 / 1 天 / 7 天 / 30 天快捷选项）。
- **速率限制**：可限制每个 Key 每分钟的请求尝试次数，超出返回 `429` 并带 `Retry-After`。
- **输入上下文上限**：可设置每个 Key 的单次请求输入上限（按估算 tokens：中文约 1 字 = 1 token、英文约 4 字符 = 1 token、图片/文件每份约 258 tokens，工具定义也计入；四端算法一致）。超过上限时本地直接返回 `400` 拒绝，不请求上游、不消耗 Google 账号额度、不扣分享 Key 次数。
- **账号权限**：可选择全部账号、按账号等级放行，或只允许指定账号。
- **模型权限**：可关闭限制（全部模型可用），或只允许指定模型；基础模型会自动涵盖其思考等级变体。
- **状态显示**：有效 / 已停用 / 已过期 / 次数用完，一眼可见。
- **全链路生效**：本机、局域网和 Cloudflare Tunnel 鉴权都支持分享 Key。
- 管理员主 API Key 始终不受限制；所有分享 Key 共用本机账号额度。

### 2. 模型名称自定义（模型别名）

入口：**模型 → 点击某个模型 → 自定义模型名称**

- 只改变客户端看到和调用的模型名称，**上游仍然调用原模型**。
- 保存后，模型列表会返回新名称，客户端可直接用新名称发起对话。
- 自定义名称同样支持思考等级后缀（如 `-minimal`、`-low`、`-medium`、`-high`、`-xhigh`）。
- 模型列表、搜索和「复制模型 ID」都会使用新名称。
- 支持随时「恢复默认」；名称长度、非法字符及与现有模型的冲突会在保存前校验。

### 3. 自定义主题

入口：**设置 → 自定义主题**

- **日间 / 夜间分别配置**，仍由「外观」切换跟随日间或夜间主题。
- 可自定义 5 项配色：强调色、背景色、卡片背景色、主要文字、次要文字。
- 支持分别设置日间 / 夜间**背景图片**（单张最大 30 MB）及透明度（0%–100%）。
- 修改任意配色或选择背景图片会自动启用自定义主题；关闭后回到原版主题。
- 可「恢复本模式默认配色」、更换或清除背景图片。

### 4. 响应补发（补发）

用于回放一条已经保存的成功响应，便于客户端调试或临时兜底。

- 先开启 **设置 → 请求与响应 → 保存请求与响应**，让调用记录保存完整请求与响应报文。
- 在调用记录中打开一次成功的对话请求，点击「补发」。
- 设置后，**下一次协议和传输方式匹配的对话调用会直接返回这条保存的响应，不再请求上游**。
- 仅支持保存完整、未截断、HTTP 200 的对话响应；同一时间只保留一条补发，命中后自动失效，可手动取消。
- 注意：补发按协议与传输方式（如 OpenAI 流式 / 非流式）匹配，**不按模型匹配**，请确认下一次调用就是目标请求。

### 5. 按 Key 保存请求与响应（隐私隔离）

入口：**设置 → 请求与响应 → 按 Key 保存**，也可在 **设置 → Key → 编辑分享 Key** 中单独开关。

- 可为管理员 Key 和每把分享 Key 单独设置是否保存请求与响应报文；总开关仍在「设置 → 请求与响应」。
- 关闭某把 Key 后，该 Key 的新请求仍会保留调用记录和用量统计，但不会保存请求与响应报文，已有数据不受影响。
- 适合把 Key 分给他人时使用：不需要保留对方请求内容，既节省存储空间，也避免保存对方的隐私数据。
- 「记录 → 请求与响应」会按 Key 分组展示（可折叠），每个分组显示条数及该 Key 是否已关闭保存。

### 6. 调用记录增强

- 调用记录按 Key 分组展示（管理员主 Key 与各分享 Key 分别成组），默认收起，可展开查看。
- 分享 Key 的调用会显示 Key 名称；条目详情中也会记录对应的 Key。
- 搜索支持按 Key、模型、账号、请求 ID、报错查找。
- 开启「保存请求与响应」后，可在调用详情中直接查看报文或设置补发。

### 7. 其他调整

- 应用显示名改为 **GGGateway_JiQi**。
- 当前发布包使用包名 `com.gggateway.jiqi`，可与原版 `com.gggateway.app` 同时安装、数据隔离。
- 界面和关于页保留原项目与改版项目信息，便于追溯来源。

### 8. iOS v0.1.2 更新（对齐原版 iOS v0.2.3）

- **试用等级识别**：新增 `ProTrial` / `UltraTrial` 等级，解析 BenefitTier 返回的付费标志；响应头 `x-aistudio-g1-tier` 只会把等级提升到对应额度桶，不会把试用等级覆盖成正式等级。
- **付费专属模型限制**：解析 ListModels 的付费标记；`gemini-4-neon`、`gemini-4-carbon` 仅正式付费 Pro / Ultra 账号可用，试用账号调用返回 403「此模型需要付费 Pro/Ultra 账号（试用订阅不可用）。」；`gemini-3.1-pro-preview` 允许 ProTrial / UltraTrial；模型目录标签区分「需 Pro」与「需付费 Pro」。
- **额度统计**：ProTrial 计入 Pro 额度桶，UltraTrial 计入 Ultra 额度桶，自定义配额与导入导出沿用桶规则。
- **分享 Key 等级权限**：按额度桶匹配试用账号（勾选 Pro 时 ProTrial 账号同样可用，勾选 Ultra 时 UltraTrial 账号同样可用）。
- **Cookie 会话保护**：同一 Cookie 键优先保留可用且更晚过期的记录；响应 `Set-Cookie` 中失效的 SAPISID 不会抹掉现有登录态，同时仍会应用同批次其他轮换 Cookie；仅接受 Google 域 Cookie；WebKit Cookie 同步快照缺少 SAPISID 时拒绝覆盖。
- **调度与目录**：修复混合模型目录下试用账号的可用性判断（按账号各自的目录策略过滤），模型目录按账号策略聚合 `requiresPaidPlan` / `minimumTier`。

### 9. 全平台同步更新：输入上下文上限与内置教程

- **四端同步**：Windows / Linux 桌面版、Android、iOS 均新增分享 Key 的「输入上下文上限」与概览页「教程」分区；桌面版（Windows 与 Linux 共用源码）版本保持 `0.1.0`，Android `0.1.8`、iOS `0.1.2` 功能同步。
- **输入上下文上限**：在分享 Key 编辑页设置；后端在鉴权/模型检查后、预留次数与请求上游前，基于转换后的 Gemini 输入估算 tokens（系统提示词、历史消息、当前内容、工具定义/返回、图片与文件），超限立即返回 `400`（OpenAI 错误码 `context_length_exceeded`），不向上游发请求。
- **内置教程**：概览页新增「教程」分区，点击打开大尺寸教程弹窗；目录默认折叠、点击展开；涵盖额度消耗与不耗额度的报错、子 Key 分发、输入上下文上限说明、Cloudflare Tunnel 教程（含可点击外链）、客户端接入、常见报错速查、各端安装包位置、隐私备份与进阶使用。

### 10. Android v0.1.9 / iOS v0.1.3 更新（对齐原版 v0.2.4）

- **自动确认 AI Studio 使用条款修复**：新账号或条款更新后，改为先由 WAA VM 对 `accept_terms <主版本> <次版本> 0 <surface>` 计算签名，再携带签名证明（槽位 11）与日志扩展头提交 AcceptTerms，解决此前直接确认返回 403 失败的问题。
- **Gemini Helium 与后续新模型工具签名**：新增 `gemini-helium` 内置模型支持（思考等级 `MINIMAL`–`XHIGH`，续写上限 65,536 / 1,048,576）及与 `gemini-4-hydrogen` 一致的内置配额；工具调用是否要求思维签名改为按模型名与支持的思考等级判断（`gemini-3` / `gemini-4` / `gemini-helium` 必须签名，`gemini-1/2`、`gemini-omni` 及非 Gemini 模型不强制）。
- **OpenAI 兼容接口思维签名双向透传**：请求侧优先使用客户端传入的 `extra_content.google.thought_signature`（兼容 `extraContent` / `thought_signature` / `thoughtSignature`），其次按工具调用 ID 读取缓存，最后才回退占位签名；响应与流式分片写回 `extra_content.google.thought_signature` 并写入缓存，重启应用或跨设备续接对话时可保留真实签名。
- **并行工具调用签名修复（iOS）**：缺少编号的工具调用不再误用前一条缓存的签名。
- **调用记录时间线优化**：已停用账号与从未登录的账号不再产生「跳过账号」事件；需重新登录、冷却中、等级不足等仍有意义的跳过记录继续保留。
- **版本**：Android `0.1.9`（versionCode 24，签名与旧版一致可直接覆盖安装）、iOS `0.1.3`（build 4）；桌面版当时保持 `0.1.0` 并同步上述能力。

### 11. 桌面版 v0.1.1 更新（Windows / Linux）

- **Cloudflare 隧道修复**：Windows 安装版 / 便携版内置官方 `cloudflared.exe`；自动查找 PATH、数据目录 `bin/`、常见安装位置（含 `Program Files (x86)\cloudflared`、winget / scoop / chocolatey 与 Linux `/usr/local/bin`、`/usr/bin`、`/snap/bin` 等），找不到时自动下载到数据目录 `bin/`，修复「未找到 cloudflared」导致无法连接隧道的问题。
- **修复隧道请求 403**：官方 `cloudflared` 转发时 Host 为公网域名（移动端内置客户端会改写为 `127.0.0.1:端口`），本地服务在隧道开启时允许回环来源的公网 Host，并校验已学到的隧道域名；公网请求仍需 API Key / 分享 Key。
- **修复公网地址一直显示「等待分配」**：兼容 cloudflared 日志中带转义引号的 `\"ingress\"` 配置 JSON，正确解析 `hostname`。
- **修复 Windows 网页登录 Google 报 400**：登录窗口直接打开 AI Studio 由 Google 跳转到正确登录端点（与移动端一致），并使用去掉 Electron 标识的 Chrome User-Agent。
- **修复 WAA 桥接初始化 TypeError 导致 502**：WAA 空壳页改为在 `https://aistudio.google.com` 源上直接返回内置最小 HTML（对齐 iOS / Android 的 `WAAShellBridge`），不再加载 Google 真实 bscframe 页面；初始化脚本补充 `Object.hasOwn` 兼容补丁；签名失败日志附带 JS 错误信息与堆栈。
- **版本**：桌面版 `0.1.0` → `0.1.1`，之后桌面端与 Android / iOS 一样按版本号迭代发布。

### 12. 桌面版 v0.1.2 更新（Windows / Linux）

- **新增「选择登录浏览器」**：Google 会拒绝在应用内嵌浏览器里登录（提示「此浏览器或应用可能不安全」）。现在点击「网页登录添加」/「重新登录」会弹出登录方式窗口，自动检测本机已安装的浏览器（Chrome / Edge / Brave / Vivaldi / Opera / Chromium / Firefox / Safari，并标注系统默认浏览器），由用户自行选择用哪个浏览器登录，也可手动指定浏览器可执行文件。选中的浏览器使用独立的临时配置目录启动（不影响平时使用的浏览器数据），登录完成并跳回 AI Studio 后，应用通过 DevTools 协议自动读取 Google Cookie、保存账号，然后关闭浏览器并清理临时目录。Firefox / Safari 没有可用的调试协议，列表中标注为不支持并引导使用 Chrome / Edge 或「粘贴 Cookie 添加」；原来的「应用内窗口登录」仍保留为备选。
- **修复账号卡片左侧胶囊开关点击无反应**：开关输入框此前不可点击（`pointer-events: none` 且外层不是 `<label>`），现在覆盖整个开关区域、可点击、键盘可聚焦；账号启用/停用与分享 Key 启用/停用一并修复。
- **修复正式 Pro 账号调用付费模型时上游返回 403「The caller does not have permission」**：首次遇到该错误时自动重新检测账号等级，并改用「去掉 tier 头 + 强制默认 AI Studio 站点 API Key」的请求头重试一次；仍失败则只对该账号的该模型冷却 30 分钟、刷新该账号模型目录并自动换号；全部失败时返回明确的 403 说明（提示在账号页「检测等级」或确认 AI Studio 网页可用）。
- **版本**：桌面版 `0.1.1` → `0.1.2`。

### 17. 桌面版 v0.1.7 更新（Windows / Linux）

修复设置页 Cloudflare 隧道的交互问题：点击「重新连接隧道」会清空尚未保存的 Token、切换到其他页面后未保存内容丢失，以及启用隧道时无法保存 / 首次连接长时间不显示公网地址或错误。**Windows 与 Linux 共用同一份源码，两端同时生效**。

- **重新连接隧道不再清空输入**：此前点击「重新连接隧道」成功后按后端返回配置整页重绘，尚未保存的 Token 被已保存配置覆盖。现在新增设置表单草稿 `S.settingsDraft`，渲染设置页时优先使用草稿，输入或切换任意 `cfg-*` 字段及页面切换都会保留未保存内容，仅在「保存设置」成功、「放弃修改并重新载入」或保存并连接成功后才清空。
- **「保存并重新连接隧道」**：设置页按钮现在先比较表单与已保存配置，隧道相关字段（开关、Token、连接数、协议、cloudflared 路径）有改动时先校验 Token 格式并保存，再按新配置启动 / 重启隧道；Token 为空或无效时直接提示，不再用旧配置静默重连。
- **隧道状态实时刷新**：设置页在隧道阶段、连接数、主机名、错误、最近消息或运行状态变化时自动重绘（未保存输入由草稿保护，输入时不打断）。
- **状态提示与错误日志**：cloudflared 已连上 Cloudflare 但未取得公网主机名时，提示到 Zero Trust 控制台为该隧道添加 Public Hostname；cloudflared 的 `ERR` / `error` 输出去重后写入运行日志并显示在隧道卡片。
- **测试**：UI 冒烟新增 `tunnelDraftSurvivesNav`、`tunnelTokenKept`、`tunnelReconnectSaves` 断言。
- **版本**：桌面版 `0.1.6` → `0.1.7`。

### 16. 桌面版 v0.1.6 更新（Windows / Linux）

修复 Cloudflare 隧道长耗时流式请求约 125 秒被断开、网页登录 / Cookie 登录态约 2 小时失效两个问题，并同步 Android v0.1.10 的分享 Key 能力。**Windows 与 Linux 共用同一份源码，两端同时生效**，由 GitHub Actions 在 `windows-latest` 与 `ubuntu-latest` 同时构建并发布。

- **隧道流式首包前保活**：官方 `cloudflared` 不附加 `x-gg-tunnel-origin`，此前 `_isFromLocalTunnel()` 恒为 `false` 导致首包前保活从不生效，且 `SSE_PRE_HEADER_KEEPALIVE_MS = 100000` 晚于 Cloudflare 约 100 秒的空闲断开阈值。现在在 loopback + token 校验前提下，支持按 `cf-ray` / `cf-connecting-ip` / `cdn-loop` 或已知隧道域名判定可信隧道；新增 `preHeaderKeepaliveDelayMs`（默认 12000，5000–30000）与 `preHeaderKeepaliveScope`（`tunnel` / `all` / `off`，默认 `tunnel`）；OpenAI 流式与 Gemini SSE 共用，Gemini 非 SSE JSON 数组不写 keepalive；SSE 响应头 `Cache-Control: no-cache, no-transform`；提前提交后的失败沿用原有收尾逻辑，并修复开启报文保存时该路径响应不结束的问题。
- **登录态自动续期**：新增 `sessionRotate.js`，向 `https://accounts.google.com/RotateCookies` 发起真实轮换，合并新的 `__Secure-1PSIDTS` / `__Secure-3PSIDTS` 并落盘；保活默认每 30 分钟轮换（可配 10–90 分钟，按账号错峰 0–3 分钟，PSIDTS 剩余不足 30 分钟优先轮换），日志区分 200 正常 / 401 需要重新登录 / 网络失败并脱敏；401 时强制轮换并重建签名桥重试一次；waa-bridge 签名后 60 秒节流同步分区 Cookie；轻量轮换失败时可用隐藏窗口加载真实页面兜底；设置页新增「会话自动续期」开关与「会话续期间隔（分钟）」。
- **同步 Android v0.1.10**：分享 Key 失败 / 取消调用也计次（本地校验拦下的不扣）；新增每日定时自动刷新（每天指定时间仅清零次数或换取全新 Key，启动补执行，15 秒检查）；分享 Key 列表、编辑 / 新建弹窗与内置教程文案同步调整。
- **测试**：新增 `scripts/test-session-rotate.js`（54 条断言）与 `scripts/test-shared-key-refresh.js`（109 条断言），并纳入 `npm test` 与桌面发布工作流的 Windows / Linux 后端测试。
- **版本**：桌面版 `0.1.5` → `0.1.6`。

### 15. 桌面版 v0.1.5 更新（Windows / Linux）

修复 v0.1.4 仍然存在的「含工具调用的请求稳定 403 `The caller does not have permission`」问题，并加固 403 重试、Cookie 写入与 WAA 签名校验。**Windows 与 Linux 共用同一份源码，两端同时生效**；桌面端源码、构建工作流与发布包均已纳入本仓库，由 GitHub Actions 在 Windows / Linux 上构建并发布。

- **工具调用请求稳定 403（核心根因）**：`src/main/gateway/wire.js` 的 `contentDigest(wire)` 此前只对 `text` / `inlineData` / `fileData` 追加摘要片段，对 `functionCall`、`functionResponse`、`executableCode`、`codeExecutionResult` 等非文本 part 直接跳过（且 `fileData` 分支漏了 `continue`）。服务端校验 WAA proof 时会对每个 part 都追加一个片段（非文本 part 追加空串）再 `join(' ')` 做 SHA-256，因此只要消息历史里出现任意一次 `assistant.tool_calls` 或 `role: "tool"`，摘要就与服务端不一致并返回 403。现补齐空串占位。
- **403 重试逻辑**：首次收到 `403 authentication` 时强制重建 WAA 签名桥，并先重新检测账号等级，仅当有效等级不带付费 tier header 时才剥离 `x-aistudio-g1-tier`，Pro / Ultra 账号重试不再丢失 tier 头。
- **签名桥加固**：`applyCookiesToPartition` 按 `__Host-` 前缀 Cookie 规则写入；`_applyMeta` 同时兼容 `dict.authuser` / `dict.authUserIndex`；`_signWAABridge` 拦截长度不足或包含 `FNL/SecurityError` 等降级内容的无效签名。
- **Cookie JSON 导入兼容**：`parseCookieRows` 额外兼容 `content` / `expiresAt` / `isSecure` / `isHTTPOnly` 字段。
- **回归测试**：新增 `scripts/test-content-digest.js`（9 条断言，覆盖纯文本、`functionCall` / `functionResponse`、多轮追问、并行工具调用、`thoughtSignature`、文本与工具调用同轮、`inlineData` / `fileData` 混合），并纳入 `npm test`。
- **构建与发布**：桌面端源码入库到 `GGGateway-Desktop/`；新增 `.github/workflows/desktop-release.yml`，推送 main 或 `desktop-v*` 标签即自动构建 Windows 安装版 / 便携版与 Linux AppImage / deb，并生成源码包一并附加到 Release。
- **版本**：桌面版 `0.1.4` → `0.1.5`。

### 14. 桌面版 v0.1.4 更新（Windows / Linux）

针对用户反馈的「仍有 403」「频繁要重新登录」「隧道很慢甚至连不上」三个问题：

- **修复间歇性上游 403 `The caller does not have permission`（v0.1.3 引入的回归）**：现象是同一账号、同一模型，签名成功（22ms / 8ms）但一个请求 403、相隔 70 秒的另一个请求 200。根因是 v0.1.3 新增的「签名窗口分区 Cookie 回写」使用了**整份替换**：签名窗口里只有被写进去的 Google 域 Cookie，是真实会话的**子集**，从不包含上游域（`alkalimakersuite-pa.clients6.google.com`）的 Cookie；回写时只校验「有没有 SAPISID」就整体覆盖，上游域 Cookie 被抹掉，导致请求头的 `Cookie` 与签发 WAA proof 时的会话不一致。现在改为按 `name + domain + path` **合并**，只刷新轮换后的值、**永不删除**仍然有效的 Cookie，并保留「合并后若丢失 SAPISID 则拒绝写入」的保护。
- **修复频繁要求重新登录**：与上面同一个根因——整份替换会丢掉 Google 轮换出来的 `__Secure-1PSIDTS` / `__Secure-3PSIDTS`，会话随之失效。改为合并后轮换值会被正确写回账号。
- **修复 Cloudflare 隧道很慢甚至连不上**：cloudflared 默认使用 **QUIC（UDP）**，在不少网络环境下 UDP 被严重限速甚至阻断，表现为连接缓慢或始终注册不上边缘连接。现在默认强制 `--protocol http2`（TCP），并在「设置 → 隧道传输协议」提供 `HTTP/2（推荐）/ QUIC / 自动` 三档，修改后隧道自动重启生效。
- **版本**：桌面版 `0.1.3` → `0.1.4`。

---

### 13. 桌面版 v0.1.3 更新（Windows / Linux）

针对「所有请求都返回 403 `The caller does not have permission`」的根因修复（对照 iOS / Android 的 `WAAShellBridge` 与仓库 `shared/scripts/playground-hook.js`）：

- **签名窗口从未写入账号 Cookie（403 根因）**：`waa-bridge` 模式此前只创建了带 `persist:gg-acct-*` 分区的隐藏窗口，却从未调用 `applyCookiesToPartition`，窗口内 `document.cookie` 为空、WAA VM 的子请求全部匿名，签出的 `proof` 无法与外层 `SAPISIDHASH` / `Cookie` 绑定。现在每次准备签名与加载空壳页前都会把账号 Cookie 写入该分区。
- **签名窗口内的兜底请求不再脱离账号分区**：拦截 `https` 后回退使用的 `electron.net.fetch` 之前没有传 `session`（走默认会话、无 Cookie），现在固定使用账号分区的 session。
- **空壳页顶层地址改为正常的临时会话地址**：此前把顶层窗口加载在 `https://aistudio.google.com/app/_/bscframe`，WAA VM 读到的 `window.location.href` 是子沙箱路径。现在与移动端一致（`loadHTMLString(_:baseURL:)` / `loadDataWithBaseURL`），空壳 HTML 承载在 `/prompts/new_chat?temporary=true&model=...`（或 `/u/N/prompts/new_chat`）；解释器的辅助 iframe 仍加载 Google 真实的 `/app/_/bscframe`，仅当 VM 初始化失败时自动回退到内置空壳 iframe 并重试一次。
- **User-Agent 与 Chromium 指纹自洽**：此前硬编码 `Chrome/131.0.0.0`，与 Electron 45 实际内核不符，且 `navigator.userAgentData` 未同步。现在 UA 由 `process.versions.chrome` 按平台生成，并通过 `session.setUserAgent(ua, userAgentMetadata)` 同步品牌与完整版本。
- **补齐 `full-page` 模式缺失的注入脚本**：桌面端此前从未打包 `src/main/gateway/playground-hook.js`（读取失败还被静默吞掉），切到 `full-page` 必定报「页面尚未准备完成」。现已随源码打包，并在脚本缺失 / 注入失败时给出明确错误。
- **DOM 交互加固**：快照脚本改用原生 `value` setter、`focus()` 与 `keydown` / `keyup` 事件。
- **登录态保活（缓解 401）**：新增每 10 分钟一次的轻量保活（`GetAiStudioBenefitTier`），触发 Google 轮换 `__Secure-1PSIDTS` / `__Secure-3PSIDTS` 并合并 `Set-Cookie`，同时刷新账号等级；签名窗口分区内轮换出的 Cookie 也会同步回账号。
- **上游代理**：设置中的 `upstreamProxyHint` 此前完全没有被使用，现在支持 `host:port` 或 `http://user:pass@host:port`，上游 RPC 与 WAA 控制请求通过 CONNECT 隧道走该代理（设置页新增「上游代理」输入框）。
- **版本**：桌面版 `0.1.2` → `0.1.3`。

---

## 继承自原版的核心能力

- **双协议兼容**：同时提供 OpenAI Chat Completions 与 Gemini 原生接口，共享同一本地端口、鉴权和账号调度；支持流式 / 非流式、函数工具调用、图片多模态输入、Google 搜索、思考等级控制和长输出自动续写。
- **双签名模式**：默认轻量 WAA 桥接（省内存、启动快），也可切回完整 AI Studio 网页兼容模式兜底。
- **多账号池与自动调度**：支持网页登录与 Cookie 导入、粘性 / 轮询调度、拖拽调整顺位、模型级与账号级冷却、失败重试与自动切号，以及按账号等级自动合并模型目录。
- **每日额度追踪**：按太平洋时间零点周期统计单账号与全池的调用次数、Token 消耗及剩余次数，支持自定义配额上限和 JSON 导入导出。
- **移动端后台保活**：Android 前台服务、忽略电池优化、悬浮窗保活等。
- **内置 Cloudflare Tunnel**：支持 Token 或完整安装命令，1–4 条连接、切网自动重连和流式心跳保活。改版中同样支持分享 Key 鉴权。
- **本地观测与排障**：运行日志、调用记录、可选原始请求与响应报文（默认关闭）。

Android WebView 能力差异沿用原版自动降级策略，详见原版 README。

---

## 快速上手

1. 安装 APK，打开「账号 → 添加账号」，通过网页登录或导入 Cookie 添加 Google 账号。
2. 在「概览」页启动本地服务，等待运行中。
3. 复制 Base URL 和 API Key（或到 **设置 → Key** 创建分享 Key）。
4. 在客户端填入对应协议的 Base URL 与 API Key，拉取模型列表即可调用。

### 接口速查

默认端口 `18080`，可在「设置」中修改。鉴权支持 `Authorization: Bearer <Key>`、`x-api-key: <Key>`、`x-goog-api-key: <Key>` 或查询参数 `?key=<Key>`。

| 协议 | 模型列表 | 对话 / 生成接口 | 客户端 Base URL |
| --- | --- | --- | --- |
| **OpenAI** | `GET /v1/models` | `POST /v1/chat/completions` | `http://<地址>:<端口>/v1` |
| **Gemini 原生** | `GET /v1beta/models` | `POST /v1beta/models/{model}:generateContent`<br>`POST /v1beta/models/{model}:streamGenerateContent` | `http://<地址>:<端口>` |

模型 ID 默认带 `pg-` 前缀（可通过模型列表获取）；如果为模型设置了自定义名称，模型列表和请求中都会使用新名称。支持思考等级的模型可在名称后追加 `-minimal` / `-low` / `-medium` / `-high` / `-xhigh`。

---

## 下载与安装

- 前往 [Releases](https://github.com/Extremely2333/GGGateway_JiQi/releases) 下载对应平台安装包：
  - **iOS / iPadOS**：下载 `GGGateway-JiQi-iOS-v*.ipa`（需 **iOS / iPadOS 17.0 及以上**，通过 TrollStore、AltStore、SideStore 或自签工具安装；Bundle ID 为 `com.gggateway.jiqi`，可与原版 `com.gggateway.app` 并存）。
  - **Android**：下载 `GGGateway-JiQi-v*.apk`（需 **Android 10 / API 29 及以上**，包名 `com.gggateway.app.dev`，可直接覆盖安装）。
  - **Windows 桌面版**：下载 `GGGateway_JiQi.Setup.0.1.7.exe`（安装版）或 `GGGateway_JiQi.0.1.7.exe`（便携版），支持 Windows 10/11；安装包已内置 `cloudflared.exe`。
  - **Linux 桌面版**：下载 `GGGateway_JiQi-0.1.7-x86_64.AppImage`（便携版）或 `gggateway-jiqi_0.1.7_amd64.deb`（Debian / Ubuntu 安装包）；也可下载 `GGGateway-Desktop-linux-src-v0.1.7.tar.gz` 在 Linux 上执行 `npm install && npm run dist:linux` 构建（Linux 端会自动查找系统 cloudflared 或自动下载到数据目录 `bin/`）。
  - **源码包**：各平台发布附件中包含对应源码压缩包（Android：`GGGateway-JiQi-Android-v*-source.zip`，桌面：`GGGateway-JiQi-Desktop-v*-source.zip`，iOS：仓库 `main` 分支 / 标签）。
- 如需自行构建 iOS 工程：在 macOS 安装 `xcodegen` 后进入 `iOS/` 目录执行 `xcodegen generate --spec project.yml`，或推送 `ios-v<版本号>` 标签由 GitHub Actions 自动构建并发布未签名 IPA（`ios-v0.1.2` 起构建会先校验版本与标签一致，当前为 `ios-v0.1.3`）。

---

## 已知问题与反馈

- 遇到异常欢迎附上复现步骤、平台/机型信息与日志反馈。
- 「补发」需要先开启「保存请求与响应」，否则调用详情中不会出现可补发的报文。

---

## 隐私与安全

- 网关默认只监听本机回环地址；开启局域网访问或 Cloudflare Tunnel 后才会对外提供接口，请使用强 API Key 并妥善保管。
- 账号凭据和 Cookie 使用系统级安全存储加密保存；日志和请求头会自动隐去密钥与 Cookie；原始请求与响应保存默认关闭。
- 分享 Key 权限独立，但仍会共用本机账号额度；请按需限制次数、有效期、速率、模型和账号范围。
- 本项目为独立开源工具，与 Google 无任何关联，仅供个人学习、研究与本地开发测试使用；请遵守 Google AI Studio 相关条款及所在地区法律法规。

---

## 开源协议与致谢

- 原项目：[GoldenglowMeow/GGGateway](https://github.com/GoldenglowMeow/GGGateway)（GNU Affero General Public License v3.0）。
- 改版仓库：[Extremely2333/GGGateway_JiQi](https://github.com/Extremely2333/GGGateway_JiQi)。
- 本改版在原作者授权下发布，并沿用 [AGPL-3.0](https://github.com/GoldenglowMeow/GGGateway/blob/main/LICENSE) 协议；源码与发行包见改版仓库及 Release 附件。
- 感谢原项目作者 GoldenglowMeow 以及所有为该工具做出贡献的人。

