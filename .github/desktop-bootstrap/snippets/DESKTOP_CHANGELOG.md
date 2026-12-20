### 桌面版 v0.1.5 更新（2026-12-20，Windows / Linux）

修复 v0.1.4 仍然存在的「含工具调用的请求稳定 403 `The caller does not have permission`」问题，并加固 403 重试与 Cookie / 签名链路。Windows 与 Linux 共用同一份源码，两端同时生效。

1. **工具调用请求稳定 403（核心根因，已修）**：`src/main/gateway/wire.js` 的 `contentDigest(wire)` 之前只把 `text` / `inlineData` / `fileData` 推入摘要片段，对 `functionCall`、`functionResponse`、`executableCode`、`codeExecutionResult` 等非文本 part 直接跳过；而服务端校验 WAA proof 时会对每个 part 都追加一个片段（非文本 part 追加空串），再 `join(' ')` 做 SHA-256。只要对话历史里出现任意一次 `assistant.tool_calls` 或 `role: "tool"`，摘要就会与服务端不一致并返回 403。现补齐非文本 part 的空串占位，并修复 `fileData` 分支缺少 `continue` 的问题。
2. **403 重试逻辑**：首次收到 `403 authentication` 时改为强制重建 WAA 签名桥（`forceRebootstrap`），并先重新检测账号等级，仅当有效等级不带付费 tier header 时才剥离 `x-aistudio-g1-tier`；Pro / Ultra 账号重试时不再丢失 tier 头。
3. **签名桥加固**：`applyCookiesToPartition` 按 `__Host-` 前缀 Cookie 的规则写入（不设 `domain`、`path: '/'`、`secure: true`）；`_applyMeta` 同时兼容 `dict.authuser` 与 `dict.authUserIndex`；`_signWAABridge` 拦截长度不足或包含 `FNL/SecurityError` 等降级内容的无效签名。
4. **Cookie JSON 导入兼容**：`parseCookieRows` 额外兼容 `content` / `expiresAt` / `isSecure` / `isHTTPOnly` 字段。
5. **回归测试**：新增 `scripts/test-content-digest.js`，覆盖纯文本、工具调用、工具返回、多轮混合与图片 part 的摘要计算。

