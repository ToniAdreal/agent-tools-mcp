# Changelog

## 0.3.0

- MCP Resources surface: `resources/list`, `resources/templates/list`, and `resources/read` expose URI-addressed read-only views (`task://<taskId>`, `settlement://<taskId>`, `audit://recent[/<limit>]`) served from the same engine state as the tools. URI parsing is fail-closed (scheme allowlist, single-segment ids, traversal/encoding rejected with `INVALID_RESOURCE_URI`); missing records return `RESOURCE_NOT_FOUND` (-32004).
- MCP Prompts surface: `prompts/list` and `prompts/get` serve two parameterized templates (`dispute-brief`, `task-acceptance-checklist`) rendered by pure functions from engine state, with fail-closed argument validation (required/type/unknown/length). Unknown prompts return `UNKNOWN_PROMPT` (-32002).
- `initialize` now declares all three primitives (`tools`, `resources` with `subscribe: false`, `prompts`); `resources/subscribe` returns METHOD_NOT_FOUND. Discovery lists without engine data stay open; `resources/list`, `resources/read`, and `prompts/get` require the per-call API key and share the per-key rate-limit bucket with tool calls.
- Audit records gain an `action` class (`TOOL_CALL`, `RESOURCE_READ`, `PROMPT_GET`); resource reads are labeled by scheme only, with ids covered by the argument hash. Test suite grows 35 → 54, including a mutation check that removing the URI validation turns the traversal tests red.

## 0.2.0

- Tool-call audit log: every `tools/call` attempt records timestamp, key fingerprint (never the plaintext key), tool name, argument hash, classified outcome, and duration in a bounded ring (default 1000) with NDJSON export (`auditEntries()` / `exportAuditNdjson()`).
- Per-key token-bucket rate limiting (default burst 60, refill 10/second), checked after auth and before execution; over-limit calls return `RATE_LIMITED` (-32003) with `retryAfterMs` and do not run. Disable with `rateLimit: false`.
- Structured error taxonomy: five categories (`AUTH_FAILED`, `UNKNOWN_TOOL`, `INVALID_ARGUMENTS`, `TOOL_EXECUTION_FAILED`, `RATE_LIMITED`) mapped to wire codes in the exported `TOOL_ERROR_TAXONOMY`; tool-call errors carry `data.category`, domain tool errors carry `structuredContent.error.category`.
- Demo prints the audit NDJSON export; test suite grows 21 → 35.

## 0.1.0

- Initial release: MCP server over stdio (JSON-RPC 2.0) with `initialize`, `ping`, `tools/list`, `tools/call`.
- Five tools: `task.create`, `task.advance`, `task.get`, `escrow.quote`, `settlement.status`, backed by a self-contained in-memory task/escrow engine.
- Per-call API-key auth with constant-time comparison; named error codes for protocol, auth, parameter, and domain failures.
- Scripted demo (`npm run demo`) and 21 protocol/engine tests.
