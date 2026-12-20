## 桌面版 v0.1.5 更新（Windows / Linux）

修复 v0.1.4 仍然存在的「含工具调用的请求稳定 403 `The caller does not have permission`」问题，并加固 403 重试、Cookie 写入与 WAA 签名校验。**Windows 与 Linux 共用同一份源码，两端同时生效。**

### 1. 工具调用请求稳定 403（核心根因，已修）

**现象**：纯文本、多轮对话、长上下文、仅声明 `tools` 列表的请求都返回 `HTTP 200`；但只要消息历史里出现任意一次 `assistant.tool_calls`（`functionCall`）或 `role: "tool"`（`functionResponse`），上游 `MakerSuiteService/GenerateContent` 立刻返回 `HTTP 403 PERMISSION_DENIED`。OpenAI 兼容接口下的各类 Agent / 工具调用客户端因此全部不可用。

**根因**：`src/main/gateway/wire.js` 的 `contentDigest(wire)` 只对 `text` / `inlineData` / `fileData` 向摘要片段数组追加内容，对 `functionCall`、`functionResponse`、`executableCode`、`codeExecutionResult` 等非文本 part 直接跳过（且 `fileData` 分支缺少 `continue`）。服务端校验 WAA proof 时会对每个 part 都追加一个片段（非文本 part 追加空串）再 `join(' ')` 做 SHA-256，于是含工具调用的请求摘要与服务端不一致，稳定触发 403。

**修复**：补齐非文本 part 的空串占位，并给 `fileData` 分支补上 `continue`。

### 2. 403 重试逻辑（`upstream.js`）

- 首次收到 `403 authentication` 时设置 `forceRebootstrap = true`，重建 WAA 签名桥；
- 先重新检测账号等级，仅当有效等级不带付费 tier header 时才设置 `suppressTierHeader: true`；Pro / Ultra 账号重试时不再丢失 `x-aistudio-g1-tier`（`TIER1` / `TIER2`）。

### 3. Cookie 写入、元数据同步与签名校验加固（`signer.js`）

- `applyCookiesToPartition`：按 `__Host-` 前缀 Cookie 规则写入（不设 `domain`、`path: '/'`、`secure: true`，`.google.com` 归属 `accounts.google.com`）；
- `_applyMeta`：同时兼容 `dict.authuser` 与 `dict.authUserIndex`；
- `_signWAABridge`：拦截长度不足或包含 `FNL/SecurityError`、`FNL/TypeError`、`FNL/ReferenceError`、`FNL~` 等降级内容的无效签名。

### 4. Cookie JSON 导入兼容（`accounts.js`）

`parseCookieRows` 额外兼容 `content` / `expiresAt` / `isSecure` / `isHTTPOnly` 字段。

### 5. 回归测试与构建

- 新增 `scripts/test-content-digest.js`（9 条断言）：纯文本、`functionCall`、`functionResponse`、工具调用多轮追问、并行工具调用、`thoughtSignature`、文本 + 工具调用同轮、`inlineData` / `fileData` 混合，并已纳入 `npm test`；
- 新增 `.github/workflows/desktop-release.yml`：推送 main 或 `desktop-v*` 标签（也可手动触发）即在 `ubuntu-latest` 构建 Linux AppImage / deb、在 `windows-latest` 构建 Windows 安装版 / 便携版，生成源码包并统一附加到对应 Release，同时把桌面端源码提交回 `main`；
- 安装包文件名与 v0.1.4 保持一致：`GGGateway_JiQi.Setup.0.1.5.exe`、`GGGateway_JiQi.0.1.5.exe`、`GGGateway_JiQi-0.1.5-x86_64.AppImage`、`gggateway-jiqi_0.1.5_amd64.deb`。

### 验证

- 基于 v0.1.4 应用本补丁后实测：最小工具调用复现（`user` → `assistant.tool_calls` → `role: "tool"`）在 `pg-gemini-helium` 与 `pg-gemini-4-neon` 均由 `HTTP 403` 恢复为 **`HTTP 200`**；工具返回后继续追问恢复 `HTTP 200`；约 89k tokens 长上下文含工具调用的流式请求恢复 `HTTP 200`，无重试、无报错；
- `node scripts/test-content-digest.js`：`ALL CONTENT DIGEST TESTS PASSED`（9 条断言）；
- `node scripts/test-local-server.js`：`ALL LOCAL SERVER TESTS PASSED`；
- `node scripts/test-controller.js`：`184 assertions`，`ALL CONTROLLER TESTS PASSED`。

## 下载

- `GGGateway_JiQi.Setup.0.1.5.exe`：Windows 安装版（内置 `cloudflared.exe`）
- `GGGateway_JiQi.0.1.5.exe`：Windows 便携版（内置 `cloudflared.exe`）
- `GGGateway_JiQi-0.1.5-x86_64.AppImage`：Linux 便携版
- `gggateway-jiqi_0.1.5_amd64.deb`：Linux 安装包（Debian / Ubuntu）
- `GGGateway-JiQi-Desktop-v0.1.5-source.zip`：桌面版源码（Windows / Linux 共用）
- `GGGateway-Desktop-linux-src-v0.1.5.tar.gz`：Linux 源码包（`npm install && npm run dist:linux` 自行构建）

> 如果暂时不想重装：关闭应用后，用新包里的 `app.asar` 覆盖安装目录 `resources/app.asar` 即可（Windows 默认在 `%LOCALAPPDATA%\Programs\GGGateway_JiQi\resources\`；Linux AppImage 解包目录或 `/opt/GGGateway_JiQi/resources/`），重新打开后界面版本号应显示 **v0.1.5**。
>
> 安装包未做代码签名，Windows SmartScreen 可能提示「未知发布者」，选择「仍要运行」即可。
