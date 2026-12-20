### v0.1.5 验证记录（2026-12-20）

| 项目 | 结果 |
| --- | --- |
| `node scripts/test-content-digest.js` | 通过（`ALL CONTENT DIGEST TESTS PASSED`，9 条断言） |
| `node scripts/test-local-server.js` | 通过（`ALL LOCAL SERVER TESTS PASSED`） |
| `node scripts/test-controller.js` | 通过（`184 assertions`，`ALL CONTROLLER TESTS PASSED`） |
| 工具调用 403 实测 | 基于 v0.1.4 应用本补丁后：最小工具调用复现（`user` → `assistant.tool_calls` → `role: "tool"`）在 `pg-gemini-helium` 与 `pg-gemini-4-neon` 均由 `HTTP 403` 恢复为 `HTTP 200`；工具返回后继续追问、约 89k tokens 长上下文含工具调用的流式请求均为 `HTTP 200`（详见 `FIX_REPORT.md`） |
| Windows 安装包 / 便携版 | 由 `.github/workflows/desktop-release.yml` 在 `windows-latest` 上执行 `npm run dist:win` 产出（本补丁只改 `src/main/gateway/` 下的 JS，不涉及原生模块） |
| Linux AppImage / deb | 由 `.github/workflows/desktop-release.yml` 在 `ubuntu-latest` 上执行 `npm run dist:linux` 产出并附加到 Release |

