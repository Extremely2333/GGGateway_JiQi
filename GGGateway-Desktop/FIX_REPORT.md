# GGGateway_JiQi v0.1.4 修复补丁说明

本补丁基于 **GGGateway_JiQi v0.1.4**，用于修复包含工具调用（`tool_calls` / `role: "tool"`）的对话请求稳定触发上游 `HTTP 403 PERMISSION_DENIED: The caller does not have permission` 的问题，并同步修复 3 处相关边界缺陷。

> 本补丁包仅包含通用源码与差异补丁，不包含任何用户数据、Cookie、API Key 或日志。

---

## 1. 核心根因修复（`src/main/gateway/wire.js`）

### 问题现象
- 纯文本、多轮对话、长上下文、仅声明 `tools` 列表的请求均返回 `HTTP 200`；
- 但只要消息历史中出现任意一次 `assistant.tool_calls`（`functionCall`）或 `role: "tool"`（`functionResponse`），上游 `MakerSuiteService/GenerateContent` 立即返回 `HTTP 403 PERMISSION_DENIED: The caller does not have permission`。

### 根因定位
在 `src/main/gateway/wire.js` 的 `contentDigest(wire)` 中：
- 当前实现仅对 `PartSlot.text`、`PartSlot.inlineData`、`PartSlot.fileData` 向 `fragments` 数组追加片段，且 `fileData` 分支缺少 `continue`；
- 对其他所有 part 类型（`functionCall`、`functionResponse`、`executableCode`、`codeExecutionResult`）**直接跳过未推入元素**。
- 而 Google AI Studio 服务端校验 WAA proof 时，对每个 part 都会追加一个片段（非 text/inlineData/fileData 推入空串 `""`），再执行 `fragments.join(' ')` 后做 SHA-256。
- 跳过非文本 part 会导致 `fragments.join(' ')` 缺少空格占位符，SHA-256 摘要与服务端预期不一致，从而触发 `403 PERMISSION_DENIED`。

### 修复内容
在 `contentDigest(wire)` 的 `PartSlot.fileData` 分支补上 `continue;`，并在 `for (const part of parts)` 循环末尾添加 `fragments.push('');`。

---

## 2. 403 重试逻辑修复（`src/main/gateway/upstream.js`）

### 问题
原版收到 `403 authentication` 后：
1. 重试时直接设置 `headerOptions = { suppressTierHeader: true, forceDefaultAPIKey: true }`，即使重新检测账号仍为 `Pro` / `Ultra` 也会剥离 `x-aistudio-g1-tier`（`TIER1`/`TIER2`），导致 Pro/Ultra 专属模型在重试时必然无权访问；
2. 未设置 `forceRebootstrap = true`，没有重建 WAA 签名桥。

### 修复内容
- 首次收到 `403 authentication` 时设置 `forceRebootstrap = true` 重建签名桥；
- 先执行 `fetchBenefitTier` 重新检测等级，仅当有效等级不包含付费 tier header（即 `!tiers.tierHeaderValue(effectiveTier)`）时才设置 `suppressTierHeader: true`。

---

## 3. Cookie 写入、元数据同步与 WAA 签名校验加固（`src/main/gateway/signer.js`）

1. **`applyCookiesToPartition`**：修复 `__Host-` 前缀 Cookie 的写入规则（RFC 6265bis / Electron 要求 `__Host-` Cookie **不能**设置 `domain`，必须 `path: '/'` 且 `secure: true`；若原 domain 为 `.google.com` 则归属 `accounts.google.com`）。
2. **`_applyMeta`**：同时兼容 `dict.authuser` 与 `dict.authUserIndex`（`_prepareWAABridge` 传入的键名为 `authUserIndex`）。
3. **`_signWAABridge`**：除检查 `raw.startsWith('!')` 外，增加最小长度及异常降级 token 检测（拦截 `FNL/SecurityError`、`FNL/TypeError`、`FNL/ReferenceError`、`FNL~`），避免无效签名直接发往上游。

---

## 4. Cookie JSON 导入字段兼容（`src/main/gateway/accounts.js`）

- `parseCookieRows` 除标准 `value` / `expirationDate` / `expires` / `secure` / `httpOnly` 外，额外兼容 `content` / `expiresAt` / `isSecure` / `isHTTPOnly` 字段，方便导入不同浏览器插件或网关导出的 Cookie JSON。

---

## 5. 验证结果

在基于 v0.1.4 应用本补丁后实测：
- 最小工具调用复现（`user` → `assistant.tool_calls` → `role: "tool"`）在 `pg-gemini-helium` 与 `pg-gemini-4-neon` 均由 `HTTP 403` 恢复为 **`HTTP 200`**；
- 工具返回后继续追问（`user` → `tool_calls` → `tool` → `user`）恢复 **`HTTP 200`**；
- 真实长上下文（约 89k tokens）含工具调用的流式请求恢复 **`HTTP 200`**，无任何重试或报错。

---

## 6. 如何使用本补丁包

- 直接查看或应用补丁：`git apply v0.1.4-fix.patch`
- 或直接用包内 `src/main/gateway/` 下的 4 个文件对比/覆盖合并到对应路径：
  - `src/main/gateway/wire.js`
  - `src/main/gateway/upstream.js`
  - `src/main/gateway/signer.js`
  - `src/main/gateway/accounts.js`
