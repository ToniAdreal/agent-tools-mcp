# Changelog

## 0.7.0

- Long-running tasks (`src/tasks.ts`): task-augmented `tools/call` (`params.task`, optional client `ttl` clamped to a one-hour ceiling and reported honestly) returns a working handle immediately and runs built-in or `async` embedder handlers in the background. `tasks/get` polls status (`working`/`completed`/`failed`/`cancelled`), `tasks/result` replays the exact synchronous outcome and never blocks (`TASK_NOT_READY` -32008 while working), `tasks/cancel` aborts the handler's `context.signal` and discards late results (counted), `tasks/list` pages handles with the shared cursor scheme. Per-tool `execution.taskSupport` declaration (built-ins `optional`, embedder default `forbidden`, `required` refuses synchronous calls; async handlers refuse synchronous calls with `ASYNC_TOOL_REQUIRES_TASK` before the body runs). TTL retention covers working period plus result fetch window; lazy fail-closed expiry with bounded tombstones (`TASK_EXPIRED` -32009 vs `TASK_NOT_FOUND` -32007), bounded registry (`TASK_REGISTRY_FULL` -32011), terminal transitions push `notifications/tasks/status`, progress/log flow for the task's whole life, elicitation precedes task creation, and the original call is audited once at settle/cancel/expiry while `tasks/*` audits under the new `MCP_TASK` action. Documented subset: no blocking `tasks/result`, no `input_required`, in-process registry. Demo runs a task-augmented quote end to end.
- Client-controlled logging (`src/logging.ts`, shipped since 0.6.0): `logging/setLevel` over the eight RFC 5424 levels with severity-filtered `notifications/message` records, advertised only when a notification sink is wired (`LOGGING_UNAVAILABLE` -32006 otherwise), threshold per-session and reset by a fresh `initialize`; built-in elicitation-wait and tool-failure logs carry names/codes only, embedder handlers log through the call context. Test suite grows 137 → 157, including a mutation check that returning an empty result for a working task turns the `TASK_NOT_READY` tests red.

## 0.6.0

- Resource subscriptions (`src/notifications.ts`): `resources/subscribe` / `resources/unsubscribe` for concrete resource URIs, guarded and audited like resource reads, idempotent, fail-closed on malformed (`INVALID_RESOURCE_URI`) and missing (`RESOURCE_NOT_FOUND`) URIs. Subscribed changes push `notifications/resources/updated` (URI only): task advances update the `task://` and `settlement://` views, guarded calls update subscribed `audit://recent` views. Unsubscribed resources never push.
- List-changed notifications: task creation sends `notifications/resources/list_changed`; new embedder registration (`registerTool` / `registerPrompt`, custom-only `unregisterTool` / `unregisterPrompt`, built-ins cannot be shadowed or removed) sends the matching tools/prompts list-changed and runs through the same audited, rate-limited paths. List-changed is suppressed (and counted) before `initialize`.
- Honest capability advertisement: `subscribe`/`listChanged` read `true` exactly when a `clientNotification` sink is wired (stdio wires one); without a sink subscribe fails closed with `SUBSCRIPTIONS_UNAVAILABLE` (-32005). A throwing sink is counted in `notificationStats()` and never blocks the triggering change. Subscriptions clear on a fresh `initialize`. Demo subscribes, advances, and unsubscribes. Test suite grows 85 → 99, including a mutation check that removing the subscription filter turns the unsubscribed-update test red.

## 0.5.0

- Client-capability negotiation (`src/client.ts`): `initialize` capabilities gate the two server-initiated requests, fail-closed when undeclared. `elicitation/create` form mode with a validated flat-primitive requested-schema subset (string enum/length/pattern, numeric bounds, boolean, required), accept content re-validated against the sent schema, decline/cancel carrying no content, named timeout (`ELICITATION_TIMEOUT`). `handleLineAsync` elicits missing `task.create` fields after auth verification; decline/cancel never executes the tool.
- `roots/list` fetching with cache + `notifications/roots/list_changed` invalidation; roots must be local `file://` URIs. New `workspace.readText` tool scoped to declared roots (lexical + realpath checks, so `..` traversal and symlink escapes are refused; 64 KiB read cap).
- Audit actions `ELICITATION` / `ROOTS_LIST` record schema/URI hashes and the three-state outcome only — never user input or root paths. The stdio entry point is now bidirectional (`srv-<n>` ids for server-initiated requests). Demo exercises elicitation and roots. Test suite grows 72 → 85.

## 0.4.0

- Cursor pagination on all four list methods (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`): opaque cursors encode the next offset plus a fingerprint of the full list, `params.pageSize` is clamped to the configured `maxPageSize` (default 50, also the default page size), the last page omits `nextCursor`, and tampered, stale (list changed between pages), or cross-list cursors fail closed with `INVALID_CURSOR` (-32602). New `src/pagination.ts` (`paginate`/`encodeCursor`/`decodeCursor`/`listFingerprint`, exported).
- `completion/complete`: prefix completion for prompt arguments (`taskId` from existing task ids, `dispute-brief` `focus` from a declared vocabulary, `reviewer` deliberately empty) and resource template variables (segments of existing concrete resources), capped at `maxCompletionValues` (default/hard ceiling 100) with `total` and `hasMore`. Guarded by the per-call API key and audited under the completed surface's action (`PROMPT_GET`/`RESOURCE_READ`); unknown prompts return `UNKNOWN_PROMPT` (-32002), unknown templates `UNKNOWN_RESOURCE_TEMPLATE` (-32602).
- `initialize` now also declares the `completions` capability. Demo pages through `tools/list` and runs both completion ref shapes. Test suite grows 54 → 72, including a mutation check that removing the cursor fingerprint validation turns the tampered-cursor test red.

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
