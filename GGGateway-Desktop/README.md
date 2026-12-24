# GGGateway_JiQi · 桌面版（Windows / Linux）

> 把 [Extremely2333/GGGateway_JiQi](https://github.com/Extremely2333/GGGateway_JiQi)（功能已对齐原仓库 v0.2.4，基于 [GoldenglowMeow/GGGateway](https://github.com/GoldenglowMeow/GGGateway)）的**全部网关能力**原样移植到电脑端的 Electron 桌面应用。
>
> 本机 Google AI Studio 网页登录态 → 标准 **OpenAI / Gemini** 本地 API 网关，支持本机、局域网与 Cloudflare Tunnel 公网调用。

`Windows 10/11` · `Linux (x64 / arm64)` · `Electron 45` · `Node.js 20+` · `GNU AGPL-3.0` · `桌面版 v0.1.7`

### 桌面版 v0.1.7 更新（2026-12-24，Windows / Linux）

修复设置页 Cloudflare 隧道的交互问题：点击「重新连接隧道」会清空尚未保存的 Token、切换到其他页面后未保存内容丢失，以及启用隧道时无法保存 / 首次连接长时间不显示公网地址或错误。**Windows 与 Linux 共用同一份源码，两端同时生效。**

1. **重新连接隧道不再清空输入**：此前点击「重新连接隧道」成功后按后端返回的配置整页重绘，尚未保存的 Token 被已保存配置覆盖。现在新增设置表单草稿 `S.settingsDraft`，监听所有 `cfg-*` 字段的输入与变更并实时记录表单；渲染设置页时以草稿覆盖已保存配置，切换到其他页面时保留，仅在「保存设置」成功、「放弃修改并重新载入」或「保存并重新连接隧道」保存成功后清空。
2. **「保存并重新连接隧道」**：设置页的隧道按钮现在先比较当前表单与已保存配置，隧道相关字段（开关、Token、连接数、协议、cloudflared 路径）有改动时先校验 Token 格式并调用 `updateConfig` 保存，再按新配置启动 / 重启隧道；Token 为空或无效时直接提示，不再用旧配置静默重连。
3. **隧道状态实时刷新**：轮询会比较隧道指纹（阶段、连接数、主机名、错误、最近消息、运行状态、cloudflared 路径与版本等），发生变化时自动重绘设置页；未保存输入由草稿保护，正在编辑输入框时不打断，不再停留在「正在连接」「等待分配…」。
4. **状态提示与 cloudflared 错误日志**：cloudflared 已连上 Cloudflare 但未取得公网主机名时，提示到 Zero Trust 控制台为该隧道添加 Public Hostname；cloudflared 的 `ERR` / `error` 输出去重后写入运行日志（`Tunnel` 分类）并显示在隧道卡片的「错误」行。
5. **测试**：UI 冒烟新增 `tunnelDraftSurvivesNav`、`tunnelTokenKept`、`tunnelReconnectSaves` 断言。

### 桌面版 v0.1.6 更新（2026-12-23，Windows / Linux）

修复 Cloudflare 隧道长耗时流式请求约 125 秒被断开、网页登录 / Cookie 登录态约 2 小时失效两个问题，并同步 Android v0.1.10 的分享 Key 能力。**Windows 与 Linux 共用同一份源码，两端同时生效。**

1. **隧道流式首包前保活（已修）**：官方 `cloudflared` 不附加 `x-gg-tunnel-origin`，此前 `_isFromLocalTunnel()` 恒为 `false`，首包前提前写 200 与 `: keepalive` 的代码永远不会执行；且 `SSE_PRE_HEADER_KEEPALIVE_MS = 100000` 晚于 Cloudflare 约 100 秒空闲断开阈值。现保留 token 校验，并在 loopback 前提下支持按 `cf-ray` / `cf-connecting-ip` / `cdn-loop` 或已知隧道域名判定可信隧道；新增 `preHeaderKeepaliveDelayMs`（默认 12000，5000–30000）与 `preHeaderKeepaliveScope`（`tunnel` / `all` / `off`，默认 `tunnel`），设置页「本地服务」新增对应控件；OpenAI 流式与 Gemini SSE 共用，Gemini 非 SSE 的 JSON 数组不写 keepalive；SSE 响应头 `Cache-Control: no-cache, no-transform`；提前提交后的失败沿用原有收尾逻辑，并修复开启「保存请求与响应」时该路径响应不结束的挂起问题。
2. **登录态自动续期（已修）**：新增 `src/main/gateway/sessionRotate.js`，向 `https://accounts.google.com/RotateCookies` 发起真实轮换，把新的 `__Secure-1PSIDTS` / `__Secure-3PSIDTS` 按 `name + domain + path` 合并回账号并落盘（日志只输出 Cookie 名、值 SHA-256 前 8 位与 `expiresAt`）。保活改为「先判断是否需要轮换 → 再探测账号等级 → 结果落盘」，默认每 30 分钟轮换（可配 10–90 分钟、按账号错峰 0–3 分钟、PSIDTS 剩余不足 30 分钟优先轮换），日志区分探测 200 正常 / 401 需要重新登录 / 网络失败；401 时强制轮换并重建签名桥重试一次；waa-bridge 签名后 60 秒节流同步分区 Cookie；轻量轮换失败时可用隐藏窗口加载真实页面兜底（18 秒超时、不显示窗口）；设置页「上游调用与签名」新增「会话自动续期」开关与「会话续期间隔（分钟）」。
3. **同步 Android v0.1.10**：分享 Key 请求通过鉴权、模型、速率与输入上下文检查并预留次数后，成功 / 失败 / 取消都计 1 次（本地校验拦下的不扣）；新增每日定时自动刷新（每天指定时间仅清零次数，或换取不冲突的全新 Key 使旧 Key 立即失效；启动补执行，运行期每 15 秒检查）；分享 Key 列表、编辑 / 新建弹窗与内置教程文案同步调整。

### 桌面版 v0.1.5 更新（2026-12-20，Windows / Linux）

修复 v0.1.4 仍然存在的「含工具调用的请求稳定 403 `The caller does not have permission`」问题，并加固 403 重试与 Cookie / 签名链路。Windows 与 Linux 共用同一份源码，两端同时生效。

1. **工具调用请求稳定 403（核心根因，已修）**：`src/main/gateway/wire.js` 的 `contentDigest(wire)` 之前只把 `text` / `inlineData` / `fileData` 推入摘要片段，对 `functionCall`、`functionResponse`、`executableCode`、`codeExecutionResult` 等非文本 part 直接跳过；而服务端校验 WAA proof 时会对每个 part 都追加一个片段（非文本 part 追加空串），再 `join(' ')` 做 SHA-256。只要对话历史里出现任意一次 `assistant.tool_calls` 或 `role: "tool"`，摘要就会与服务端不一致并返回 403。现补齐非文本 part 的空串占位，并修复 `fileData` 分支缺少 `continue` 的问题。
2. **403 重试逻辑**：首次收到 `403 authentication` 时改为强制重建 WAA 签名桥（`forceRebootstrap`），并先重新检测账号等级，仅当有效等级不带付费 tier header 时才剥离 `x-aistudio-g1-tier`；Pro / Ultra 账号重试时不再丢失 tier 头。
3. **签名桥加固**：`applyCookiesToPartition` 按 `__Host-` 前缀 Cookie 的规则写入（不设 `domain`、`path: '/'`、`secure: true`）；`_applyMeta` 同时兼容 `dict.authuser` 与 `dict.authUserIndex`；`_signWAABridge` 拦截长度不足或包含 `FNL/SecurityError` 等降级内容的无效签名。
4. **Cookie JSON 导入兼容**：`parseCookieRows` 额外兼容 `content` / `expiresAt` / `isSecure` / `isHTTPOnly` 字段。
5. **回归测试**：新增 `scripts/test-content-digest.js`，覆盖纯文本、工具调用、工具返回、多轮混合与图片 part 的摘要计算。

### 桌面版 v0.1.4 更新（2026-12-19）

针对用户反馈的三个问题：

1. **间歇性上游 403 `The caller does not have permission`（v0.1.3 引入的回归）**
   v0.1.3 新增的「签名窗口分区 Cookie 回写」使用了**整份替换**：签名窗口里只有写进去的 Google 域 Cookie，是真实会话的**子集**，从不包含上游域（`alkalimakersuite-pa.clients6.google.com`）的 Cookie。回写时只校验「有没有 SAPISID」就整体覆盖，于是上游域 Cookie 被抹掉——请求头里的 `Cookie` 与签发 WAA proof 时的会话不再一致，上游判 403。这解释了为什么同一账号同一模型会**时好时坏**（19:49 失败、19:50 成功）。
   现改为按 `name + domain + path` **合并**：只刷新轮换后的值，**永不删除**仍然有效的 Cookie；同时保留「合并后若丢失 SAPISID 则拒绝写入」的保护。

2. **频繁要求重新登录**
   同一个根因。整份替换会丢掉 Google 轮换出来的 `__Secure-1PSIDTS` / `__Secure-3PSIDTS`，会话随之失效。改为合并后轮换值会被正确写回。

3. **Cloudflare 隧道很慢甚至连不上**
   cloudflared 默认使用 **QUIC（UDP）**，在不少网络环境下 UDP 被严重限速甚至阻断，表现为连接缓慢或始终注册不上边缘连接。现在默认强制 `--protocol http2`（TCP），并在「设置 → 隧道传输协议」提供 `HTTP/2（推荐）/ QUIC / 自动` 三档；修改后隧道会自动重启生效。

### 桌面版 v0.1.3 更新（2026-12-19）

针对「全部请求 403 `The caller does not have permission`」的根因修复（对照 iOS / Android 的 `WAAShellBridge` 与仓库 `shared/scripts/playground-hook.js`）：

- **签名窗口从未写入账号 Cookie（403 的根因，已修）**：`waa-bridge` 模式此前只创建了带 `persist:gg-acct-*` 分区的隐藏窗口，却从未调用 `applyCookiesToPartition`。窗口内 `document.cookie` 为空，WAA VM 发出的子请求全部匿名，签出的 `proof` 无法与外层 `SAPISIDHASH` / `Cookie` 绑定，上游直接判 403。现在每次准备签名（以及加载空壳页之前）都会把账号 Cookie 写入该分区。
- **签名窗口内的兜底请求不再脱离账号分区（已修）**：拦截 `https` 后回退使用的 `electron.net.fetch` 之前没有传 `session`，走的是默认会话（无 Cookie）。现在固定使用账号分区的 session。
- **空壳页顶层地址改为正常的临时会话地址（已修）**：此前把顶层窗口加载在 `https://aistudio.google.com/app/_/bscframe`，导致 WAA VM 读到的 `window.location.href` 是子沙箱路径。现在与移动端一致（`loadHTMLString(_:baseURL:)` / `loadDataWithBaseURL`），空壳 HTML 承载在 `/prompts/new_chat?temporary=true&model=...`（或 `/u/N/prompts/new_chat`）；解释器的辅助 iframe 仍加载 Google 真实的 `/app/_/bscframe`，只有当 VM 初始化失败时才自动回退到内置空壳 iframe 并重试一次。
- **User-Agent 与 Chromium 指纹自洽（已修）**：此前硬编码 `Chrome/131.0.0.0`，而窗口实际是 Electron 45 的高版本 Chromium，且 `navigator.userAgentData` 未同步。现在 UA 由 `process.versions.chrome` 生成（并按平台生成 Windows / macOS / Linux 标识），同时通过 `session.setUserAgent(ua, userAgentMetadata)` 同步品牌与完整版本。
- **补齐 `full-page` 模式缺失的注入脚本（已修）**：桌面端从未打包 `src/main/gateway/playground-hook.js`（仓库 `shared/scripts/playground-hook.js`），而读取失败被静默吞掉，切到 `full-page` 必定报「页面尚未准备完成」。现已随源码打包，并在脚本缺失 / 注入失败时给出明确错误。
- **DOM 交互加固**：快照脚本改用原生 `value` setter、`focus()` 与 `keydown` / `keyup` 事件（此前只赋值并派发 `input` / `change`）。
- **登录态保活（缓解 401）**：新增每 10 分钟一次的轻量保活（`GetAiStudioBenefitTier`），既触发 Google 轮换 `__Secure-1PSIDTS` / `__Secure-3PSIDTS` 并合并 `Set-Cookie`，也顺带刷新账号等级；签名窗口分区里轮换出的 Cookie 现在也会同步回账号。
- **上游代理（隐患修复）**：设置中的 `upstreamProxyHint` 此前完全没有被使用。现在支持 `host:port` 或 `http://user:pass@host:port`，上游 RPC 与 WAA 控制请求都会通过 CONNECT 隧道走该代理（零依赖实现）。
- 版本号：`0.1.3` → `0.1.4`

### 桌面版 v0.1.2 更新（2026-12-19）

- **新增「选择登录浏览器」（修复 Google 报「此浏览器或应用可能不安全」）**：点击「网页登录添加」/「重新登录」后会弹出登录方式窗口，自动检测本机已安装的浏览器（Chrome / Edge / Brave / Vivaldi / Opera / Chromium / Firefox / Safari，标注系统默认浏览器），由用户自行选择用哪个浏览器登录；也可点「选择其他浏览器…」手动指定可执行文件。选中的浏览器会以**独立的临时配置目录**启动（不影响平时使用的浏览器数据），登录完成并跳回 AI Studio 后，应用通过 DevTools 协议自动读取 Google Cookie、保存账号，然后关闭浏览器并清理临时目录。Firefox / Safari 没有可用的调试协议，列表中会标注为不支持并引导使用 Chrome / Edge 或「粘贴 Cookie 添加」。原来的「应用内窗口登录」仍保留在弹窗里作为备选
- **修复账号卡片左侧胶囊开关点击无反应**：开关的 `input` 之前是 `pointer-events: none` 且外层不是 `<label>`，点击胶囊轨道不会触发勾选。现在输入框覆盖整个开关区域、可点击、键盘可聚焦（账号启用/停用与分享 Key 启用/停用同一处样式，一并修复）
- **修复正式 Pro 账号调用付费模型时上游返回 403「The caller does not have permission」**：该错误通常来自本地保存的等级提示或页面 API Key 已过期。现在首次遇到 403 无权限时，会自动重新检测该账号等级，并改用「去掉 tier 头 + 强制默认 AI Studio 站点 API Key」的请求头重试一次；若仍失败，则只对该账号的该模型冷却 30 分钟、刷新该账号的模型目录并自动换下一个账号；全部账号都失败时返回明确的 403 说明（提示在账号页「检测等级」或确认 AI Studio 网页可用），不再是一句含糊的「上游 HTTP 403」
- 版本号：`0.1.1` → `0.1.2`

### 桌面版 v0.1.1 更新（2026-12-19）

- **Cloudflare 隧道开箱可用**：Windows 安装版 / 便携版内置官方 `cloudflared.exe`（`resources/bin/cloudflared.exe`）；自动识别 PATH、数据目录 `bin/`、Windows 常见安装位置（`Program Files (x86)\cloudflared`、winget / scoop / chocolatey 等）与 Linux 常见路径（`/usr/local/bin`、`/usr/bin`、`/snap/bin`、`~/.local/bin` 等），仍找不到时自动下载官方二进制到数据目录 `bin/`。修复此前在 Windows / Linux 上直接报「未找到 cloudflared」的问题
- **修复隧道转发请求被 403 拦截**：官方 `cloudflared` 会把公网域名放进 `Host` 头转发给本机回环端口（移动端内置隧道客户端会改写为 `127.0.0.1:端口`）。本地服务现在在隧道开启时接受来自回环地址的公网 Host（并校验已从 cloudflared 日志学到的域名），公网请求仍需 API Key / 分享 Key 鉴权
- **修复隧道公网地址一直显示「等待分配」**：cloudflared 日志中的配置 JSON 引号是转义的（`\"ingress\"`），重写日志解析，兼容转义与未转义两种格式并提取 `hostname`
- **修复 Windows 网页登录 Google 报 400**：登录窗口改为直接打开 AI Studio（与移动端一致，由 Google 跳转到正确的登录端点），并使用去掉 Electron 标识的 Chrome User-Agent；登录过程中弹出的 Google 窗口改为在当前登录窗口内打开
- **修复 WAA 桥接初始化 TypeError 导致请求 502**：WAA 空壳页改为由应用在 `https://aistudio.google.com` 源上直接返回内置的最小 HTML（与 iOS / Android 的 `WAAShellBridge` 一致），不再加载 Google 真实 bscframe 页面；初始化脚本补充 `Object.hasOwn` 兼容补丁；签名异常日志现在包含 JS 错误信息与堆栈，错误提示附带具体原因
- 版本号开始随桌面端更新：`0.1.0` → `0.1.1`（Windows 安装包 / 便携版文件名同步为 `0.1.1`）

---

## 一、功能对照（原版有的，这里都有）

| 模块 | 说明 | 桌面实现位置 |
| --- | --- | --- |
| **双协议网关** | `POST /v1/chat/completions`（OpenAI）与 `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent`（Gemini 原生），共享同一端口、鉴权与账号调度 | `src/main/gateway/localServer.js` |
| **兼容路由** | `/v1/responses`、`/v1beta/openai/chat/completions`、`/v1beta/openai/models`、`/v1beta/models` 等 | `localServer.js` |
| **流式 / 非流式** | OpenAI SSE、Gemini SSE（`alt=sse`）与 JSON 数组流、同步 JSON；流式空闲 keep-alive（25s） | `localServer.js` + `converters.js` |
| **工具调用思维签名** | Gemini 3/4 与 `gemini-helium` 工具调用自动注入思考签名；OpenAI 兼容接口双向透传（请求优先使用客户端 `extra_content.google.thought_signature`，其次按工具调用 ID 使用缓存，最后才回退占位签名；响应与流式分片写回 `extra_content.google.thought_signature` 并缓存） | `converters.js` |
| **多模态 / 工具 / 搜索** | 图片输入、函数工具调用、Google 搜索 grounding、思考等级（`-minimal/low/medium/high/xhigh`）、长输出自动续写 | `converters.js` `wire.js` `upstream.js` `grounding.js` |
| **双签名模式** | `waa-bridge`（轻量 WAA 解释器桥接，默认）与 `full-page`（隐藏 AI Studio 页面 + 注入脚本） | `signer.js` `waa.js` |
| **条款自动确认** | 新账号或条款更新后，先由 WAA VM 对 `accept_terms <主版本> <次版本> 0 <surface>` 签名，再携带签名证明（槽位 11）与 `x-goog-ext-519733851-bin` 头提交 AcceptTerms，修复直接确认返回 403 的问题 | `waa.js` `signer.js` |
| **多账号池** | 网页登录添加（**可自选本机浏览器登录**，绕过 Google 对内嵌浏览器的限制）、粘贴 Cookie 导入 / 更新、启用停用、重命名、置顶 / 上下移 / 拖拽排序、按账号等级自动合并模型目录、冷却与验证标记、区域暂停；识别 **Free / ProTrial / Pro / UltraTrial / Ultra**（读取 BenefitTier 付费标志），响应头 `x-google-ai-studio-user-tier` 不会把试用等级覆盖成正式等级 | `tiers.js` `accounts.js` `services/browserLogin.js` + 账号页 |
| **账号调度** | `fill-first` / `round-robin`、失败重试 / 切号、自动重试（次数 / 间隔）、`maxActiveWebViews`；付费专属模型限制（`ListModels` 付费标记 + 内置 `gemini-4-neon` / `gemini-4-carbon` 仅正式付费 Pro / Ultra 可用，试用订阅返回 403「此模型需要付费 Pro/Ultra 账号（试用订阅不可用）」；`gemini-3.1-pro-preview` 允许 ProTrial） | `models.js` `catalog.js` `upstream.js` |
| **每日额度** | 按太平洋时间零点统计每账号 / 全池调用次数与 Token，按等级配置上限（次数 / Token），JSON 导入导出与变更预览；ProTrial 按 Pro 桶、UltraTrial 按 Ultra 桶统计与限额 | `services/quota.js` + 额度页 |
| **Gemini Helium** | 内置 `pg-gemini-helium` 模型（思考等级 `MINIMAL`–`XHIGH`，续写上限 65,536 / 1,048,576），内置配额与 `gemini-4-hydrogen` 一致；工具调用要求思考签名 | `models.js` `services/quota.js` |
| **分享 Key（分 Key）** | `JiQi-` 前缀 32 位随机 Key；次数上限（仅成功请求扣次）、每分钟速率（429 + Retry-After）、有效期（1 小时 / 1 天 / 7 天 / 30 天 / 自定义）、模型权限、账号权限、等级权限（支持 ProTrial / UltraTrial，并按额度桶匹配，如勾选 Pro 同时允许 ProTrial 账号）、**输入上下文上限**（按估算 tokens，超限本地直接拒绝、不请求上游、不扣次数）、按 Key 开关保存报文；复制 / 编辑 / 重新生成 / 重置次数 / 启停 / 删除 | `sharedKeys.js` + `contextLimit.js` + 分享 Key 页 |
| **内置教程** | 概览页「教程」分区，点击弹出大尺寸教程弹窗；目录默认折叠可展开，涵盖额度消耗规则、子 Key 分发、输入上下文上限、Cloudflare Tunnel 教程、客户端接入、各端安装包与常见报错，外链点击用系统浏览器打开 | `tutorial-content.js` + `app.js` |
| **模型别名** | 自定义客户端看到的模型名（含思考等级后缀），上游仍调用原模型；冲突 / 非法字符保存前校验；恢复默认 | `models.js` + 模型与别名页 |
| **响应补发** | 任选一条成功的对话报文，下一次协议 + 传输方式匹配的请求直接返回该响应（不再请求上游），一次命中即失效，可手动取消 | `replay.js` + 原始报文 / 调用详情 |
| **原始报文** | 默认关闭；开启后保存请求头、请求体、上游 wire 请求、上游原始响应 / 分轮响应 / 合并响应、客户端原始 / 合并响应、上下游分片；按 Key 分组、可折叠；报文 JSON / SSE 语法高亮、单段存为文件、大报文按续写轮次导出所选轮次的请求体与响应 | `capture.js` `services/rawtraffic.js` + 原始报文页 |
| **按 Key 保存报文** | 管理员（`ownerSaveCaptures`）与每把分享 Key（`saveCaptures`）独立开关 | 设置 / 分享 Key 编辑 |
| **调用记录** | 实时活动 + 历史归档；按调 Key 分组（默认收起，显示条数与该 Key 是否关闭保存）；搜索 Key / 模型 / 账号 / 请求 ID / 报错；详情含事件时间线、Token、TTFT、耗时、重试、工具、额度尝试、复制请求 ID，并可直达报文与补发 | `trace.js` `services/invocations.js` + 调用记录页 |
| **运行日志** | 级别 / 分类筛选、导出文本、清空；按保留策略自动裁剪 | `services/logs.js` + 运行日志页 |
| **Cloudflare Tunnel** | Token 或完整安装命令，1–4 条连接，公网 HTTPS 地址，断线自动重连，流式首包前 / 空闲 keep-alive，支持分享 Key 鉴权；Windows 安装包内置 `cloudflared.exe`，找不到时自动搜索常见路径或自动下载 | `services/tunnel.js`（内置 / 调用 `cloudflared`） |
| **自定义主题** | 浅色 / 深色分别配置 5 项配色（强调 / 背景 / 卡片 / 主文字 / 次要文字）、背景图（≤30 MB）与透明度；跟随系统 / 浅色 / 深色；恢复默认 | `theme` 页 + `config.js` |
| **本地鉴权** | `Authorization: Bearer`、`x-goog-api-key`、`x-api-key`、`?key=`；本机回环免 Key 规则（未开启局域网 / 隧道时本地 API Key 可留空）、局域网访问或隧道开启时必须本地 Key（留空自动生成）、CORS 校验（同源 / 回环 / Web 源） | `localServer.js` `localkey.js` |
| **网络诊断与脚本错误码** | 上游请求按阶段记录 DNS / TCP / TLS / 发送 / 等待响应头 / 接收耗时与失败阶段、复用与协议信息（日志分类 `UpstreamNet`）；WAA 脚本错误码（超时 / 缺少入口 / 空源码 / 签名函数缺失 / 未就绪 / 已失效 / 结果无效 / JS 异常行列号）写入日志 | `upstream.js` `signer.js` |
| **Cookie 会话保护** | 同一 Cookie Key 优先保留可用且晚过期记录；响应 `Set-Cookie` 中的 SAPISID 删除不会抹掉有效登录态（同时应用同批次其他安全 Cookie）；仅接受 Google 域 Cookie；Cookie 同步结果缺少 SAPISID 时拒绝覆盖 | `accounts.js` `signer.js` `waa.js` |
| **存储占用总览** | 设置页统计各数据文件体积、条数、上限与保留策略，支持手动刷新 | `gatewayController.js` + 设置页 |

> 仅移动端才需要的「Android 前台服务 / 电池优化白名单 / 悬浮窗保活」在桌面端由 Electron 常驻主进程取代，不需要也不提供。

---

## 二、快速开始

环境要求：**Node.js 20+**（开发时使用 v22）、npm；Windows 10/11 或主流 x64 Linux 桌面环境（X11 / Wayland）。

```bash
cd GGGateway-Desktop
npm install                 # 安装 Electron 与 electron-builder（国内可配镜像，见下）
npm start                   # 启动桌面应用
```

国内网络可选用镜像：

```bash
# Windows PowerShell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"; npm install

# Linux / macOS bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install
```

首次使用：

1. 打开 **账号 → 网页登录添加**（弹出 Google 登录窗口，登录后自动抓取 Cookie 并创建账号），或 **粘贴 Cookie 添加** 导入已有的 Google Cookie（至少含 `SAPISID` / `__Secure-1PAPISID` / `__Secure-3PAPISID`）。
2. 在 **概览** 点击「启动服务」（默认自动启动，端口 `18080`），等待状态变为「运行中」。
3. 复制 **OpenAI Base URL** `http://127.0.0.1:18080/v1` 与 **访问密钥**（仅在未开启局域网 / 隧道时，访问密钥可留空，此时本机回环地址免密访问），或到 **分享 Key** 新建一把受限 Key。
4. 在客户端填入 Base URL 和 API Key，拉取模型列表即可调用。可先点「检测等级」确认账号等级（Free / ProTrial / Pro / UltraTrial / Ultra），等级决定可用模型目录（付费专属模型对试用订阅不可用）。

---

### 在 Linux 上运行（手把手）

桌面版没有 Linux 专属功能缺口，按下面步骤即可（以 **Ubuntu 22.04 / 24.04（Debian 系）** 为主，附 Fedora / Arch 包名）。

#### 第 1 步：装好系统运行库

```bash
# Ubuntu 24.04 / Debian 13
sudo apt update
sudo apt install -y curl git xdg-utils libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 \
  libatspi2.0-0 libuuid1 libsecret-1-0 libgbm1 libasound2t64
# Ubuntu 22.04 / Debian 12：把上面最后的 libasound2t64 换成 libasound2
```

```bash
# Fedora
sudo dnf install -y curl git xdg-utils gtk3 libnotify nss libXScrnSaver libXtst \
  at-spi2-atk libuuid libsecret mesa-libgbm alsa-lib

# Arch / Manjaro
sudo pacman -S --needed curl git xdg-utils gtk3 libnotify nss libxss libxtst \
  at-spi2-core libsecret mesa alsa-lib
```

安装 **Node.js 20+**（任选一种）：

```bash
# 方式一：NodeSource 官方源（Ubuntu / Debian，安装 Node 22 LTS）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# 方式二：nvm（任意发行版，无需 root）
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc && nvm install 22
node -v    # 应显示 v20 及以上
```

#### 第 2 步：进入项目并安装依赖

把 `GGGateway-Desktop` 整个目录拷到 Linux（例如 `~/GGGateway-Desktop`，不要拷 `node_modules` 和 `dist`），然后：

```bash
cd ~/GGGateway-Desktop
npm install
```

国内网络慢时可加镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
NODE_TLS_REJECT_UNAUTHORIZED=0 npm install
```

#### 第 3 步：启动应用

**方式 A：直接运行源码（最快，适合先试用）**

```bash
npm start
```

- 如果你用 `root` 账号登录，或报 sandbox 相关错误：`npm start -- --no-sandbox`
- Wayland 会话下如遇白屏 / 闪烁：`ELECTRON_OZONE_PLATFORM_HINT=auto npm start`，仍异常再试 `npm start -- --ozone-platform=x11` 或加 `--disable-gpu`
- 没有显示器的服务器（仅调试 / 后台挂网关用）：`sudo apt install -y xvfb` 后 `xvfb-run -a npm start -- --no-sandbox`

**方式 B：打成 Linux 桌面包再安装（推荐日常使用，需在 Linux 上执行）**

```bash
npm run dist:linux        # 生成 AppImage + deb，输出在 dist/
```

- 打包机缺少工具时：`sudo apt install -y dpkg fakeroot rpm`（Debian/Ubuntu）
- 产物在 `dist/` 下：`*.AppImage`（免安装单文件）与 `*.deb`（安装包），以实际输出文件名为准

使用 AppImage：

```bash
chmod +x dist/*.AppImage
./dist/*.AppImage
```

- 若提示缺少 FUSE：`sudo apt install -y libfuse2t64`（Ubuntu 22.04 / Debian 12 用 `libfuse2`），或直接 `./dist/GGGateway_JiQi-*.AppImage --appimage-extract-and-run`
- 若提示 sandbox / SUID 错误：在命令后加 `--no-sandbox`

使用 deb：

```bash
sudo apt install -y ./dist/*.deb     # 或 sudo dpkg -i dist/*.deb && sudo apt -f install
gggateway-jiqi                        # 也可在应用菜单里点 GGGateway_JiQi
```

#### 第 4 步：Linux 上的首次配置要点

- **数据目录**：`~/.config/GGGateway_JiQi`（配置、账号 Cookie、日志、额度、图标都在这里；可用环境变量 `GG_DATA_DIR=/你的路径` 覆盖）。
- **本地 Key**：首次启动会自动生成，在 **概览 → 访问密钥** 查看 / 复制。
- **cloudflared（用公网隧道才需要）**：从 Cloudflare 官方 GitHub Releases 下载 `cloudflared-linux-amd64`，放到 `~/.config/GGGateway_JiQi/bin/cloudflared` 并 `chmod +x`；或在 **设置 → Cloudflare 隧道 → cloudflared 路径** 填写绝对路径，再粘贴隧道 Token 点「验证 Token」并启用。
- **局域网访问**：在设置里开启「允许局域网访问」后，必须使用本地 API Key；并在防火墙放行端口（ufw：`sudo ufw allow 18080/tcp`；firewalld：`sudo firewall-cmd --add-port=18080/tcp --permanent && sudo firewall-cmd --reload`）。
- **开机自启（可选）**：下面以 deb 安装后的命令 `gggateway-jiqi` 为例（AppImage 则把 `Exec=` 改成 AppImage 的绝对路径）：

```bash
mkdir -p ~/.config/autostart
cat > ~/.config/autostart/gggateway-jiqi.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=GGGateway_JiQi
Exec=gggateway-jiqi
X-GNOME-Autostart-enabled=true
EOF
```

#### 第 5 步：验证（可选）

```bash
npm test                    # 后端两套测试（不需要显示器）
npm run smoke               # 有桌面时直接跑；无桌面：xvfb-run -a npm run smoke
```

> 提示：换机器 / 从 Windows 迁移账号时，把旧机器的数据目录（`%APPDATA%\GGGateway_JiQi` → `~/.config/GGGateway_JiQi`）整个拷过去即可保留账号、Key、额度与主题。

### 接口速查

默认端口 `18080`（设置中可改）。鉴权：`Authorization: Bearer <Key>`、`x-goog-api-key: <Key>`、`x-api-key: <Key>` 或 `?key=<Key>`。

| 协议 | 模型列表 | 对话 / 生成接口 | 客户端 Base URL |
| --- | --- | --- | --- |
| **OpenAI** | `GET /v1/models` | `POST /v1/chat/completions` | `http://<地址>:<端口>/v1` |
| **Gemini 原生** | `GET /v1beta/models` | `POST /v1beta/models/{model}:generateContent`<br>`POST /v1beta/models/{model}:streamGenerateContent` | `http://<地址>:<端口>` |

模型 ID 默认带 `pg-` 前缀（以模型列表为准）；设置别名后，列表与请求都使用新名称。支持思考等级的模型可在名称后追加 `-minimal` / `-low` / `-medium` / `-high` / `-xhigh`。

```bash
curl http://127.0.0.1:18080/v1/chat/completions \
  -H "Authorization: Bearer <你的 Key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"pg-gemini-3.8-flash","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

---

## 三、界面导览

| 页面 | 能力 |
| --- | --- |
| **概览** | 服务状态与启动 / 停止 / 重启、OpenAI / Gemini Base URL 复制、监听地址（本机 / 局域网）、模型目录概况；本地 API Key 显示 / 复制 / 编辑 / 生成新密钥；统计卡片；账号池摘要（含区域暂停横幅与「恢复调用」）；Cloudflare 隧道状态；最近调用 |
| **调用记录** | 按调用方（管理员 / 分享 Key）分组折叠；搜索；详情弹窗（时间线、Token、耗时、重试 / 切号、工具、额度尝试）；有保存报文时可「查看原始报文」/「补发此响应」 |
| **原始报文** | 按调用方分组；详情分区查看请求头 / 请求体 / 上游 wire / 上游原始与分轮 / 上游合并 / 客户端原始与合并 / 上下游分片，每段可复制；「补发此响应」与取消补发 |
| **运行日志** | 级别与分类筛选、刷新、导出 `.log` 文件、清空 |
| **账号** | 网页登录添加、粘贴 Cookie 添加、空账号、重命名 / authuser 编辑、更新 Cookie、检测等级、启停、置顶 / 上移 / 下移 / 拖拽排序、清除冷却 / 验证标记、删除；显示邮箱、等级、Cookie 数、API Key、签名状态、冷却详情 |
| **模型与别名** | 模型目录（等级要求、可用账号数、思考等级、输入 / 输出上限、来源、复制模型 ID、搜索）；每个模型的别名设置 / 清除 |
| **分享 Key** | 新建 / 编辑（次数、速率、输入上下文上限、有效期快捷与自定义、等级 / 模型 / 账号多选、保存报文开关）、启停、重置次数、重新生成、删除、状态与用量进度 |
| **额度** | 今日周期与重置时间；按模型展开查看各等级上限与各账号用量 / 剩余；编辑上限、恢复默认、全部恢复；粘贴 JSON → 预览变更 → 应用；导出 JSON |
| **外观主题** | 跟随系统 / 浅色 / 深色；浅色与深色各自配色（颜色选择器 + hex + 「默认」）、背景图上传 / 选择 / 清除、透明度；保存 / 还原 / 恢复默认主题 |
| **设置** | 本地服务（端口、IPv6 回环、局域网访问、兼容路由、SSE / 隧道 keep-alive、自动启动、签名并发）、上游签名与路由（`waa-bridge` / `full-page`、`fill-first` / `round-robin`、自动重试）、数据与存储（调用记录 / 运行日志保留）、原始报文、Cloudflare 隧道（启用、Token 验证、连接数、cloudflared 路径、状态与重新连接）、数据目录、关于 |

> 修改端口、IPv6、局域网访问、兼容路由并保存时，如服务正在运行会自动重启。其余设置实时生效或下次请求生效。

### Web 管理后台（浏览器访问）

除 Electron 窗口外，应用启动时还会在本机 `127.0.0.1:18081` 提供一份**同款网页管理后台**（`src/main/webAdmin.js`，环境变量 `GG_WEB_PORT` 可改端口，设为 `0` 关闭，`GG_WEB_BIND` 可改监听地址）：

- 浏览器打开 `http://127.0.0.1:18081/`，输入**访问密钥（本地 API Key）**登录后即可使用与桌面窗口完全相同的全部页面；登录态为 HttpOnly 会话 Cookie（30 天，重启进程需重新登录）。
- 接口 `POST /__gg/api/<操作名>` 与 Electron IPC 共用同一套 `gatewayController` 处理器，`GET /__gg/events` 推送服务状态 SSE，`GET /__gg/health` 用于探活；也支持 `Authorization: Bearer <本地 API Key>` 直接调用接口。
- 仅监听回环地址；需要公网/远程访问时用反向代理（如 `cloudflared`）或 SSH 端口转发，并保留密钥登录保护。纯浏览器环境下 **「网页登录添加」也可用**：点击后页面会弹出「Google 网页登录」浮层，实时显示 VPS 上弹出的登录窗口画面，可直接在画面里点击输入框并键入账号密码（支持 Ctrl+V 粘贴、Backspace/Enter/Tab 等按键），登录成功后自动关闭并保存账号；也可改用「粘贴 Cookie 添加」。
- 网页登录浮层的实现：`src/main/webAdmin.js` 新增 `/__gg/login-view/frame`（`capturePage` 抓帧 JPEG）、`/__gg/login-view/input`（`sendInputEvent` / `insertText` 转发点击与按键）、`/__gg/login-view/close`（取消并关闭登录窗），前端浮层在 `src/renderer/web-login-ui.js`。

---

## 四、Cloudflare Tunnel（公网访问）

本应用通过内置 / 调用官方 **`cloudflared`** 进程建立隧道，不内嵌第三方实现：

1. Windows 安装包已内置 `cloudflared.exe`（`resources/bin/cloudflared.exe`），无需手动安装。若使用源码运行或内置文件缺失，会依次查找：设置中填写的路径、`GG_CLOUDFLARED_PATH`、数据目录 `bin/`、PATH、常见安装位置（Windows：`Program Files (x86)\cloudflared`、`Program Files\cloudflared`、winget / scoop / chocolatey；Linux：`/usr/local/bin`、`/usr/bin`、`/snap/bin`、`~/.local/bin` 等）；仍找不到时会自动下载官方二进制到数据目录 `bin/`（Linux 也可提前执行 `curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o ~/.local/bin/cloudflared && chmod +x ~/.local/bin/cloudflared` 或使用官方 apt 仓库安装）。
2. 在 Cloudflare Zero Trust 控制台为隧道添加 Public Hostname，指向 `http://127.0.0.1:18080`。
3. 把隧道 Token（或整条 `cloudflared tunnel run --token ...` 安装命令）粘贴到 **设置 → Cloudflare 隧道**，点「验证 Token」后勾选启用并保存；服务运行时会自动拉起隧道，公网地址显示在概览 / 设置中（例如 `https://你的域名/v1`，客户端 Base URL 需带 `/v1`）。
4. 公网请求按与本地相同的鉴权规则处理（支持分享 Key）；隧道开启时本地 API Key 必须设置（留空会自动生成），客户端必须携带 Key 或分享 Key。来自隧道的请求 Host 为公网域名，本地服务在隧道开启时允许回环来源的公网 Host，不会再用 `Only loopback hosts are allowed` 拒绝。

---

## 五、数据目录

| 平台 | 路径 |
| --- | --- |
| Windows | `%APPDATA%\GGGateway_JiQi`（Electron `userData`） |
| Linux | `~/.config/GGGateway_JiQi` |
| 任意 | 环境变量 `GG_DATA_DIR` 可覆盖（测试即用此方式） |

目录内文件：`config.json`（配置 / 主题 / 别名）、`accounts.json`（账号与 Cookie）、`sharedKeys.json`、`invocations.json`、`rawTraffic.json`、`runtimeLogs.json`、`quota.json`、`modelCatalogs.json`、`WAAInterpreters/`（签名解释器缓存）、`theme-backgrounds/`（主题背景图）。

> 与 iOS 版使用系统安全存储不同，桌面版账号 Cookie 与 API Key 保存在上述本地 JSON 文件中（与 Electron 桌面应用惯例一致）；请自行限制数据目录权限，勿把数据目录提交到版本库或分享给他人。日志与请求头会自动隐去密钥 / Cookie 字符串。

---

## 六、打包发布

```bash
npm run pack         # 生成未压缩目录（dist/win-unpacked 或 dist/linux-unpacked），用于本地验证
npm run dist:win     # Windows：NSIS 安装包 + 便携版（dist/*.exe）
npm run dist:linux   # Linux：AppImage + deb（dist/*.AppImage、dist/*.deb）
npm run dist         # 依次构建 Windows 与 Linux 目标（Linux 目标建议在 Linux 机器 / 容器上构建）
```

打包配置见 `package.json` 的 `build` 字段：`appId: com.gggateway.jiqi.desktop`，图标 `assets/icon.png`（1024×1024），Linux 可执行文件名 `gggateway-jiqi`，安装包仅包含 `src/`、`assets/`、`package.json`、`LICENSE`、`README.md`。

Linux 运行 AppImage 需要 FUSE（或加 `--appimage-extract-and-run`）；`deb` 包会自动声明桌面启动器。

---

## 七、测试

```bash
npm test             # 后端测试：本地 HTTP 服务器冒烟（脚本内 mock 上游）+ 控制器集成测试
npm run smoke        # 真实 Electron UI 冒烟：加载窗口、逐页渲染、创建 Key / 保存设置 / 主题 / 添加账号 / 模型别名 / 调用记录详情等交互
```

- `scripts/test-content-digest.js`：不依赖 Electron，覆盖 `contentDigest(wire)` 的 WAA 摘要计算：纯文本、`functionCall`、`functionResponse`、工具调用多轮追问、并行工具调用、`thoughtSignature`、文本 + 工具调用同轮、`inlineData` / `fileData` 混合等（v0.1.5 新增，9 条断言）。
- `scripts/test-local-server.js`：不依赖 Electron，覆盖路由、鉴权、分享 Key、CORS、OpenAI / Gemini（流式 / 非流式 / SSE）、兼容路由、错误路径、原始报文捕获、补发、额度与调用追踪。
- `scripts/test-controller.js`：在临时 `GG_DATA_DIR` 中实例化 `GatewayController`，覆盖自动生成本地 Key、启停服务、端口变更自动重启、分享 Key 生命周期、模型别名校验、账号池增删改排序、额度导入导出与预览、主题背景上传 / 清理、隧道 Token 校验、跨实例持久化，以及 v0.2.4 的 Gemini Helium、思维签名透传与缓存、条款签名载荷、停用/未登录账号时间线静默跳过，v0.1.2 的 403 请求头降级与浏览器登录控制器入口，v0.1.3 的 WAA 签名环境、playground-hook 打包与上游代理，v0.1.4 的分区 Cookie 合并回写与隧道协议。
- `scripts/test-browser-login.js`：浏览器检测 / 解析、DevTools 协议 WebSocket 客户端（握手、16 位长度帧、分片帧）以及用本机真实 Chrome 跑通的端到端登录捕获循环。
- `scripts/test-session-rotate.js`：不依赖 Electron，覆盖 `RotateCookies` 请求格式、Cookie 合并落盘、各类跳过 / 失败状态、401 自愈（每请求最多一次）、保活流程与日志脱敏（v0.1.6 新增，54 条断言）。
- `scripts/test-shared-key-refresh.js`：不依赖 Electron，覆盖分享 Key 每日定时刷新的字段归一、时间与到期日计算、补执行、结算计次、批量刷新、新 Key 不冲突以及控制器定时器与清理（v0.1.6 新增，109 条断言）。
- `scripts/run-smoke.js`：以 `GG_SMOKE_TEST=1` 启动 Electron（使用临时数据目录，自动附加 `--no-sandbox --disable-gpu` 以兼容无 GPU 环境），并验证渲染进程无报错、10 个页面均有内容、主要交互成功（含账号胶囊开关可点击并真实切换启用状态、登录方式弹窗列出本机浏览器）。

### 本机验证记录（Windows 10 x64，2026-12-19，v0.1.4）

| 项目 | 结果 |
| --- | --- |
| `node scripts/test-local-server.js` | 通过（`ALL LOCAL SERVER TESTS PASSED`，含隧道公网 Host 校验用例） |
| `node scripts/test-controller.js` | 通过（184 条断言，含试用等级 / 付费模型限制 / Cookie 保护 / 存储占用 / 密钥留空 / 输入上下文上限规则 / v0.2.4 Helium 模型、思维签名透传、条款签名、时间线静默跳过 / 隧道日志转义解析与 hostname 提取 / cloudflared 查找 / WAA 初始化补丁与错误详情 / v0.1.2 的 403 降级请求头、浏览器列表与错误路径、目录刷新 / v0.1.3 的空壳页地址、bscframe 判定、UA 与 userAgentData 一致性、playground-hook 打包、代理解析 / v0.1.4 的分区 Cookie 合并、上游域 Cookie 保留、SIDTS 轮换写回、隧道协议默认值） |
| `node scripts/test-browser-login.js` | 通过（25 条断言；检测到 Google Chrome、Microsoft Edge；真实 Chrome 端到端登录捕获循环验证通过，临时配置目录已自动清理） |
| `npm run smoke`（源码运行 Electron） | 通过（`ALL UI SMOKE TESTS PASSED`，版本显示 v0.1.4，10 个页面渲染正常、无报错、交互全部成功；账号胶囊开关点击命中并成功切换启用状态，登录方式弹窗列出 2 个可用浏览器） |
| Electron 合成 WAA 空壳页自测 | 通过（`https://aistudio.google.com/app/_/bscframe` 返回内置 HTML，`ms-prompt-box` 与同源 iframe 均正常） |
| `electron-builder --win nsis portable`（输出到 `dist-0.1.4`） | 通过，生成 `dist-0.1.4/GGGateway_JiQi Setup 0.1.4.exe` 与 `dist-0.1.4/GGGateway_JiQi 0.1.4.exe`（便携版），两者均内置 `resources/bin/cloudflared.exe` |
| 打包后 `dist-0.1.4/win-unpacked/GGGateway_JiQi.exe` 冒烟 | 通过（与源码运行相同的 UI 冒烟结果，版本显示 v0.1.4） |
| 便携版 `dist-0.1.4/GGGateway_JiQi 0.1.4.exe` 启动 | 通过（正常生成 config.json / invocations.json 与本地 Key，端口与冒烟参数一致） |
| `dist:linux`（AppImage / deb） | 打包配置已就绪，但当前构建机为 Windows，未在本机产出；建议在 Linux 机器 / 容器中执行 `npm run dist:linux`（Linux 端未内置 cloudflared，运行时会自动查找常见路径或自动下载到数据目录 `bin/`） |

### v0.1.7 验证记录（2026-12-24）

| 项目 | 结果 |
| --- | --- |
| `npm test` | 通过（content-digest 9 条断言、local-server 全部通过、controller 184 条断言、browser-login 25 条断言、session-rotate 54 条断言、shared-key-refresh 109 条断言） |
| `npm run smoke` | 通过（`ALL UI SMOKE TESTS PASSED`；`tunnelDraftSurvivesNav`、`tunnelTokenKept`、`tunnelReconnectSaves` 均为 `true`） |
| 设置页隧道交互实测 | 通过（输入测试 Token 后点击「保存并重新连接隧道」，Token 与其他未保存项保留，配置落盘，设置页自动刷新为实时错误状态；切换页面后返回草稿仍在） |
| Windows 安装包 / 便携版、Linux AppImage / deb | 由 `.github/workflows/desktop-release.yml` 在 `windows-latest` 与 `ubuntu-latest` 分别执行 `npm run dist:win` / `npm run dist:linux` 产出并附加到 Release |

### v0.1.6 验证记录（2026-12-23）

| 项目 | 结果 |
| --- | --- |
| `npm test` | 通过（content-digest 9 条断言、local-server 含隧道首包保活与失败计次断言、controller 184 条断言、browser-login 25 条断言、session-rotate 54 条断言、shared-key-refresh 109 条断言） |
| `npm run smoke` | 通过（`ALL UI SMOKE TESTS PASSED`） |
| 130 秒延迟流式请求 | 首条 keepalive 约 12 秒到达，之后约每 25 秒一条，130 秒后正文与 `[DONE]` 完整返回，无 499 |
| 设置页与分享 Key 界面 | Electron 实机截图并验证新配置项保存落盘与回显 |
| Windows 安装包 / 便携版、Linux AppImage / deb | 由 `.github/workflows/desktop-release.yml` 在 `windows-latest` 与 `ubuntu-latest` 分别执行 `npm run dist:win` / `npm run dist:linux` 产出并附加到 Release |

### v0.1.5 验证记录（2026-12-20）

| 项目 | 结果 |
| --- | --- |
| `node scripts/test-content-digest.js` | 通过（`ALL CONTENT DIGEST TESTS PASSED`，9 条断言） |
| `node scripts/test-local-server.js` | 通过（`ALL LOCAL SERVER TESTS PASSED`） |
| `node scripts/test-controller.js` | 通过（`184 assertions`，`ALL CONTROLLER TESTS PASSED`） |
| 工具调用 403 实测 | 基于 v0.1.4 应用本补丁后：最小工具调用复现（`user` → `assistant.tool_calls` → `role: "tool"`）在 `pg-gemini-helium` 与 `pg-gemini-4-neon` 均由 `HTTP 403` 恢复为 `HTTP 200`；工具返回后继续追问、约 89k tokens 长上下文含工具调用的流式请求均为 `HTTP 200`（详见 `FIX_REPORT.md`） |
| Windows 安装包 / 便携版 | 由 `.github/workflows/desktop-release.yml` 在 `windows-latest` 上执行 `npm run dist:win` 产出（本补丁只改 `src/main/gateway/` 下的 JS，不涉及原生模块） |
| Linux AppImage / deb | 由 `.github/workflows/desktop-release.yml` 在 `ubuntu-latest` 上执行 `npm run dist:linux` 产出并附加到 Release |

> 说明：以上安装包未做代码签名，Windows SmartScreen 可能提示“未知发布者”，选择“仍要运行”即可。

---

## 八、从 Swift 源码到桌面端的对应关系

| Swift（iOS，参考实现） | 桌面端（Node.js / Electron） |
| --- | --- |
| `LocalHTTPServer.swift`、`HTTPWireParser.swift` | `src/main/gateway/localServer.js`（Node `http` 服务器 + 手写请求解析 / 路由 / 抓包逻辑） |
| `MakerSuiteClient.swift`、`WAAInterpreter*`、`Signer*` | `upstream.js`、`waa.js`、`signer.js`（Electron `BrowserWindow` 隐藏窗口签名 + WAA 解释器缓存） |
| `AppModels.swift` / 账号 / Key / 配额等 Store | `config.js`、`accounts.js`、`sharedKeys.js`、`services/{logs,invocations,rawtraffic,quota}.js` |
| 协议转换、wire 编解码、grounding、replay、capture、trace | `converters.js`、`wire.js`、`grounding.js`、`replay.js`、`capture.js`、`trace.js` |
| `CloudflareTunnelClient.swift` | `services/tunnel.js`（改为托管本机 `cloudflared` 进程） |
| SwiftUI 视图（概览 / 账号 / 模型 / Key / 记录 / 额度 / 主题 / 设置） | `src/renderer/{index.html,styles.css,app.js}`（原生 JS 单页应用） |
| App 内状态协调 | `src/main/gatewayController.js`（全部业务方法）+ `src/main/main.js`（生命周期与 IPC）+ `src/preload.js`（`window.gg` 桥） |

与移动端实现方式不同但行为等价的点：隧道由外部 `cloudflared` 进程承载（原版为内嵌客户端）；签名页在 Electron 隐藏窗口中运行（与原版同为 WKWebView / Chromium 网页环境）；「后台保活」由桌面常驻进程天然满足。

---

## 九、常见问题

- **服务启动失败 / 端口被占用**：在设置里换端口后保存；概览会显示 `lastError`，运行日志中有详细记录。
- **没有可用模型 / 请求返回 404 model_not_found**：先在账号页确认账号已登录，并点击「检测等级」；模型目录在启动后按账号等级自动发现，增删账号后会自动刷新（无需重启）。
- **账号需要验证 / 区域不支持**：打开账号的「重新登录」在网页登录窗口完成验证；若误报可在账号卡片点「清除验证标记」。区域暂停时概览会出现横幅，可手动「恢复调用」。
- **补发按钮不可用**：需要先在设置里开启原始报文捕获（且该请求的调用方允许保存），并且只能补发「成功、HTTP 200、未截断」的对话请求。
- **相册 / 图片输入**：桌面端直接支持 data URL / base64 图片输入，无相册权限概念。
- **Linux 下无法启动**：确认以当前桌面用户运行，必要时安装 `libfuse2`（AppImage）或 `libnss3 libgtk-3-0 libgbm1 libasound2` 等 Electron 运行库；无 GPU 的服务器 / 容器可加 `--no-sandbox --disable-gpu`。
- **未找到 cloudflared**：在设置 → Cloudflare 隧道的提示里可以看到自动检测结果；把 `cloudflared(.exe)` 放进数据目录 `bin/` 或填写「可执行文件路径」后重新保存。

---

## 十、协议与致谢

- 原项目：[GoldenglowMeow/GGGateway](https://github.com/GoldenglowMeow/GGGateway)（GNU AGPL-3.0）
- 改版仓库：[Extremely2333/GGGateway_JiQi](https://github.com/Extremely2333/GGGateway_JiQi)（桌面版 v0.1.7）
- 本桌面移植版沿用 **GNU AGPL-3.0** 协议，见 `LICENSE`。
- 本项目为独立开源工具，与 Google 无任何关联，仅供个人学习、研究与本地开发测试使用；请遵守 Google AI Studio 相关条款及所在地区法律法规。
