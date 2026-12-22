## 桌面版 v0.1.6 更新（Windows / Linux）

修复 Cloudflare 隧道下长耗时流式请求约 125 秒被断开的问题，以及网页登录 / Cookie 登录态约 2 小时必然失效的问题；同时同步 Android v0.1.10 的分享 Key 能力（失败 / 取消调用计次、每日定时自动刷新、列表与编辑页调整）。**Windows 与 Linux 共用同一份源码，两端同时生效**，由 GitHub Actions 在 `windows-latest` 与 `ubuntu-latest` 同时构建并发布。

### 1. Cloudflare 隧道流式请求首包前保活（`localServer.js` / `config.js` / `renderer/app.js`）

**现象**：通过 Cloudflare 隧道调用耗时较长的流式请求（例如深度思考模型），首包约 125 秒才返回时连接被边缘断开（客户端表现为 499 或直接断流）。

**根因**：官方 `cloudflared` 转发时不会附加自定义头 `x-gg-tunnel-origin`，导致 `localServer.js` 的 `_isFromLocalTunnel()` 恒为 `false`，首包前提前写 200 与 `: keepalive` 注释的逻辑成为死代码；同时原有 `SSE_PRE_HEADER_KEEPALIVE_MS = 100000` 过晚（Cloudflare 约 100 秒无字节即断开），SSE 响应头也缺少 `no-transform`。

**修复**：

- **可信隧道判定**：保留 `x-gg-tunnel-origin` 的 token 校验；在 loopback 来源前提下，请求带 `cf-ray` / `cf-connecting-ip`，或 `cdn-loop` 含 `cloudflare`，或 `Host` 命中隧道管理器已知域名时也判定为隧道请求（非 loopback 一律拒绝，未授权请求仍先返回 401/403，不会提前写 200）。
- **可配置时序与范围**：新增 `preHeaderKeepaliveDelayMs`（默认 12000，允许 5000–30000）与 `preHeaderKeepaliveScope`（`tunnel` 仅隧道请求 / `all` 所有已鉴权流式请求 / `off` 关闭，默认 `tunnel`）；保留原有 `sseKeepaliveEnabled`、`tunnelPreHeaderKeepaliveEnabled` 语义。设置页「本地服务」新增对应下拉框与毫秒输入框。
- **协议覆盖**：OpenAI 流式（`/v1/chat/completions`）与 Gemini SSE 流式（`:streamGenerateContent?alt=sse`）共用同一套逻辑；Gemini 非 SSE 的 JSON 数组响应与非流式请求不写 keepalive。SSE 响应头 `Cache-Control` 改为 `no-cache, no-transform`（保留 `X-Accel-Buffering: no`）。
- **提前提交后的失败收尾**：沿用 `committedEarly` 与 `_handleGenerationFailure`，在流中输出错误帧并以 `data: [DONE]` 结束；同时修复开启「保存请求与响应」时提前提交响应头后上游失败因 `capture` 对象传错导致响应不结束、请求挂起的问题。

### 2. 登录态约 2 小时掉线（新增 `sessionRotate.js`，`upstream.js` / `signer.js` / `gatewayController.js` / `config.js`）

**现象**：网页登录或 Cookie 导入的账号约 2 小时后失效，需要重新登录。

**根因**：原有每 10 分钟一次的会话保活只调用 `GetAiStudioBenefitTier` RPC，只会轮换同一批 Cookie，不会重新签发短寿命的 `__Secure-1PSIDTS` / `__Secure-3PSIDTS`；真正的会话轮换依赖 `https://accounts.google.com/RotateCookies`，桌面端从未调用；waa-bridge 签名后轮换出的 Cookie 也未同步回账号分区。

**修复**：

- **真实会话轮换**：新增 `src/main/gateway/sessionRotate.js`，按 `RotateCookies` 协议向 `https://accounts.google.com/RotateCookies` 发送 `POST`（`[000,"-0000000000000000000"]`，`Origin` / `Referer` 为 `accounts.google.com`，携带账号 Cookie 与平台一致的 UA），解析 `Set-Cookie` 并以「按 `name + domain + path` 合并」的方式写回账号 Cookie 后落盘，不删除仍然有效的同级 Cookie；日志只输出 Cookie 名、值 SHA-256 前 8 位与 `expiresAt`，不输出原始值。
- **保活流程**：默认每 30 分钟轮换一次（可配 10–90 分钟），按账号哈希错峰 0–3 分钟；`__Secure-1PSIDTS` 剩余有效期不足 30 分钟时优先轮换。每次保活按「先判断是否需要轮换 → 再探测账号等级 → 结果落盘」执行，日志区分探测 200 正常、401 需要重新登录、网络失败（`network_error`）与其他异常。
- **兜底轮换**：轻量轮换未得到新 PSIDTS 时，尝试用独立隐藏窗口加载 `accounts.google.com` 并同步分区 Cookie（18 秒超时、不显示窗口、不与 WAA 签名窗口冲突、同一账号 15 分钟冷却）。
- **401 自愈**：请求首次收到 401 时强制轮换 Cookie 并重建签名桥后重试一次（`authRefreshUsed` 保证每个请求最多一次）；仍为 401 则标记账号需要重新登录，不进入死循环。停用、已过期、已标记需要重新登录或编辑凭据中的账号不参与轮换。
- **签名后同步**：waa-bridge `signDigest` 成功后按账号节流（60 秒内最多一次）调用 `syncCookiesFromPartition`，把轮换出的 Cookie 同步回账号快照。
- **设置页**：「上游调用与签名」新增「会话自动续期（轮换 `__Secure-1PSIDTS`）」开关与「会话续期间隔（分钟）」（默认开启 / 30 分钟）。

### 3. 同步 Android v0.1.10 功能（`sharedKeys.js` / `localServer.js` / `gatewayController.js` / `renderer/app.js` / `tutorial-content.js`）

- **失败 / 取消的调用也计次**：分享 Key 请求通过鉴权、模型、速率与输入上下文检查并预留次数后，无论成功、上游失败、取消或断线都计 1 次；在本地校验阶段被拒绝的请求（未授权模型、次数用尽、上下文超限、限速等）不扣次数。
- **每日定时自动刷新**：每个分享 Key 可设置 `dailyRefreshEnabled`、`dailyRefreshMinuteOfDay`（0–1439，默认 16:00）、`dailyRefreshRotateKey`（到点仅清零次数，或换取一个不冲突的全新 `JiQi-` Key 使旧 Key 立即失效）；应用启动时补执行错过的刷新，运行期间每 15 秒检查一次；已停用、已过期或当天已执行的 Key 跳过。
- **界面与教程**：分享 Key 列表顶部说明、卡片元信息（显示定时刷新时间与到点行为）、新建 / 编辑弹窗新增定时刷新开关、时间与行为控件；内置教程中的额度规则、取消扣次与分享 Key 管理技巧同步更新。

### 4. 测试与验证

- 新增 `scripts/test-session-rotate.js`（54 条断言：轮换请求格式、Cookie 合并落盘、各类跳过/失败状态、401 自愈、保活流程与日志脱敏）。
- 新增 `scripts/test-shared-key-refresh.js`（109 条断言：字段归一与范围、时间与到期日计算、补执行、结算计次、批量刷新、新 Key 不冲突、控制器定时器与清理）。
- `scripts/test-local-server.js` 新增隧道首包前保活用例（可信隧道判定、`tunnel` / `all` / `off` 范围、管理员 Key 与分享 Key、未鉴权 401、Gemini SSE 与非 SSE、提前提交后失败收尾、`no-cache, no-transform`）及分享 Key 失败 / 取消计次断言。
- `.github/workflows/desktop-release.yml` 的 Windows / Linux 后端测试步骤已纳入上述两个新测试脚本。
- 本机（Windows 10 x64）实测：`npm test` 全部通过（content-digest 9、local-server、controller 184、browser-login 25、session-rotate 54、shared-key-refresh 109 断言）；`npm run smoke` 通过；130 秒延迟流式请求在首条 keepalive 12 秒到达、之后约每 25 秒一条、全程无 499。

### 5. 产物

- `GGGateway_JiQi.Setup.0.1.6.exe`：Windows 安装版（NSIS，内置 `cloudflared.exe`）
- `GGGateway_JiQi.0.1.6.exe`：Windows 便携版（内置 `cloudflared.exe`）
- `GGGateway_JiQi-0.1.6-x86_64.AppImage`：Linux 便携版
- `gggateway-jiqi_0.1.6_amd64.deb`：Linux 安装包（Debian / Ubuntu）
- `GGGateway-JiQi-Desktop-v0.1.6-source.zip`：桌面版源码（Windows / Linux 共用）
- `GGGateway-Desktop-linux-src-v0.1.6.tar.gz`：Linux 源码包（`npm install && npm run dist:linux` 自行构建）

> 如果暂时不想重装：关闭应用后，用新包里的 `app.asar` 覆盖安装目录 `resources/app.asar` 即可（Windows 默认在 `%LOCALAPPDATA%\Programs\GGGateway_JiQi\resources\`；Linux AppImage 解包目录或 `/opt/GGGateway_JiQi/resources/`），重新打开后界面版本号应显示 **v0.1.6**。
