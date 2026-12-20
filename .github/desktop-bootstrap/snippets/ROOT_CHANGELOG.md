### 15. 桌面版 v0.1.5 更新（Windows / Linux）

修复 v0.1.4 仍然存在的「含工具调用的请求稳定 403 `The caller does not have permission`」问题，并加固 403 重试、Cookie 写入与 WAA 签名校验。**Windows 与 Linux 共用同一份源码，两端同时生效**；桌面端源码、构建工作流与发布包均已纳入本仓库，由 GitHub Actions 在 Windows / Linux 上构建并发布。

- **工具调用请求稳定 403（核心根因）**：`src/main/gateway/wire.js` 的 `contentDigest(wire)` 此前只对 `text` / `inlineData` / `fileData` 追加摘要片段，对 `functionCall`、`functionResponse`、`executableCode`、`codeExecutionResult` 等非文本 part 直接跳过（且 `fileData` 分支漏了 `continue`）。服务端校验 WAA proof 时会对每个 part 都追加一个片段（非文本 part 追加空串）再 `join(' ')` 做 SHA-256，因此只要消息历史里出现任意一次 `assistant.tool_calls` 或 `role: "tool"`，摘要就与服务端不一致并返回 403。现补齐空串占位。
- **403 重试逻辑**：首次收到 `403 authentication` 时强制重建 WAA 签名桥，并先重新检测账号等级，仅当有效等级不带付费 tier header 时才剥离 `x-aistudio-g1-tier`，Pro / Ultra 账号重试不再丢失 tier 头。
- **签名桥加固**：`applyCookiesToPartition` 按 `__Host-` 前缀 Cookie 规则写入；`_applyMeta` 同时兼容 `dict.authuser` / `dict.authUserIndex`；`_signWAABridge` 拦截长度不足或包含 `FNL/SecurityError` 等降级内容的无效签名。
- **Cookie JSON 导入兼容**：`parseCookieRows` 额外兼容 `content` / `expiresAt` / `isSecure` / `isHTTPOnly` 字段。
- **回归测试**：新增 `scripts/test-content-digest.js`（9 条断言，覆盖纯文本、`functionCall` / `functionResponse`、多轮追问、并行工具调用、`thoughtSignature`、文本与工具调用同轮、`inlineData` / `fileData` 混合），并纳入 `npm test`。
- **构建与发布**：桌面端源码入库到 `GGGateway-Desktop/`；新增 `.github/workflows/desktop-release.yml`，推送 main 或 `desktop-v*` 标签即自动构建 Windows 安装版 / 便携版与 Linux AppImage / deb，并生成源码包一并附加到 Release。
- **版本**：桌面版 `0.1.4` → `0.1.5`。

