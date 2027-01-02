# agent-tools-mcp

A zero-runtime-dependency [MCP](https://modelcontextprotocol.io/) (Model Context Protocol) server in TypeScript. It speaks JSON-RPC 2.0 over newline-delimited stdio and implements all three MCP primitives for AI agents: tools (a task lifecycle, create → advance → settle, plus escrow fee quotes), resources (URI-addressed read-only views of the same engine state), and prompts (parameterized templates rendered from that state), guarded by per-call API-key auth and OAuth bearer authorization with per-tool scopes, with cursor pagination on every list method, argument completion (`completion/complete`), resource subscriptions with list-changed notifications and resumable session event replay (`Last-Event-ID` with explicit gap detection), progress reporting with cooperative request cancellation, client-controlled logging (`logging/setLevel` + `notifications/message`), long-running tasks (task-augmented tool calls with polling, result replay, cancellation, and TTL expiry), tool `outputSchema` declarations enforced against `structuredContent` before it reaches the wire, tool annotations (`readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`) with a client-side policy gate that auto-approves read-only tools and forces approval for destructive ones, idempotency keys for tool calls (recorded-result replay on retry, named reuse refusal), a bounded inbound queue with backpressure (global/per-tool/per-principal concurrency caps, fail-fast overload verdicts), dynamic tool/prompt registration, and capability-negotiated client features: elicitation (`elicitation/create`), workspace roots (`roots/list`), and sampling (`sampling/createMessage`).

Built to be read as much as run: the protocol layer, the auth check, the state machine, the resources/prompts surface, the pagination layer, the notification layer, the logging layer, the long-running-task layer, the output-schema layer, the tool-annotation/policy layer, the trace-context layer, the idempotency layer, the backpressure layer, the metrics layer, the client-capability layer, the OAuth resource-server layer, and the audit/rate-limit layer are each a single file with behavior pinned by tests (268 tests, all passing).

## Quickstart

```bash
npm install
npm test        # build + full test suite
npm run demo    # scripted protocol round-trip, printed line by line
```

Run the server on stdio:

```bash
AGENT_TOOLS_API_KEY=dev-key npm start
# or: node dist/src/index.js --api-key dev-key
```

Then speak newline-delimited JSON-RPC:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"my-agent","version":"0.1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"task.create","apiKey":"dev-key","arguments":{"title":"Write the launch post","amountCents":12500}}}
{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"uri":"task://task-1","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":5,"method":"prompts/get","params":{"name":"dispute-brief","apiKey":"dev-key","arguments":{"taskId":"task-1","focus":"late delivery"}}}
```

## Connecting a client

**Claude Code** (the key is passed to the server process via env; note the per-call key boundary below):

```bash
claude mcp add agent-tools -e AGENT_TOOLS_API_KEY=dev-key -- node /path/to/agent-tools-mcp/dist/src/index.js
```

**MCP Inspector**:

```bash
npx @modelcontextprotocol/inspector node dist/src/index.js --api-key dev-key
```

## Tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `task.create` | `title`, `amountCents`, optional `currency` (default `USD`) | the created task in `DRAFT` |
| `task.advance` | `id`, `event` (`publish`/`start`/`submit`/`approve`/`pay`/`cancel`) | the task after the transition |
| `task.get` | `id` | the task, including its lifecycle history |
| `escrow.quote` | `amountCents`, optional `feeBps` (default 250), `currency` | `{ feeCents, totalCents, ... }`, fee rounded **up** to the next cent |
| `workspace.readText` | `path`, optional `maxBytes` (≤ 65536) | UTF-8 text of a file inside a declared workspace root; outside-root and symlink escapes refused |
| `settlement.status` | `taskId` | settlement state derived from the task state |

Each tool also declares the OAuth scope a bearer token must carry to call it (`requiredScopes` in `tools/list`): `task.create`/`task.advance` need `task:write`, `task.get`/`settlement.status` need `task:read`, `escrow.quote` needs `escrow:quote`, and `workspace.readText` needs `workspace:read` (see OAuth bearer authorization below; the API key remains full access).

Lifecycle: `DRAFT → OPEN → IN_PROGRESS → IN_REVIEW → APPROVED → PAID`, with `cancel` allowed from any non-terminal state. `settlement.status` maps `PAID → settled`, `APPROVED → payable`, `CANCELLED → cancelled`, everything else → `not_payable`.

Successful `tools/call` results follow MCP convention: a `content` text block plus `structuredContent` carrying the same payload.

## Tool output schemas

Every tool also declares an `outputSchema` in `tools/list`: a JSON Schema object (`type: "object"`, `additionalProperties: false` for the built-ins) describing exactly the `structuredContent` a successful call returns, so a client can validate the payload instead of trusting prose. The declaration is enforced, not just advertised: before a successful result reaches the wire (synchronous and task-augmented calls alike) the payload is checked against the schema, and a payload that drifts from the declared shape, a float where integer cents were promised, a renamed or extra field, a missing required field, fails closed as an `OUTPUT_SCHEMA_VIOLATION` tool error and is not sent:

```json
{"jsonrpc":"2.0","id":26,"method":"tools/call","params":{"name":"quote.fee","apiKey":"dev-key","arguments":{}}}
{"jsonrpc":"2.0","id":26,"result":{"content":[{"type":"text","text":"OUTPUT_SCHEMA_VIOLATION: tool quote.fee returned structuredContent that violates its outputSchema: $.feeCents failed type (expected integer, got number)"}],"structuredContent":{"error":{"code":"OUTPUT_SCHEMA_VIOLATION","message":"tool quote.fee returned structuredContent that violates its outputSchema: $.feeCents failed type (expected integer, got number)","category":"TOOL_EXECUTION_FAILED","violations":[{"path":"$.feeCents","rule":"type","expected":"integer","actual":"number"}],"truncated":false}},"isError":true}}
```

(Real output from `npm run demo`, where an embedder-registered `quote.fee` returns `feeCents: 2.5` against its declared integer schema.) Violations name the JSON-pointer-style path, the rule, and the expected/actual types, never the offending value, and the list is capped at 20 with a `truncated` flag. Embedder tools declare `outputSchema` at `registerTool` time; the schema itself is validated fail-closed there (object-typed root, supported keywords only, compilable patterns, sane bounds, depth/node caps) and stored as a deep copy, so mutating the caller's object afterwards cannot weaken enforcement. A tool without an `outputSchema` keeps the previous unchecked behaviour, and error results (`isError: true`) are exempt: the schema describes success. The validator (`validateStructuredContent`, plus `validateOutputSchema` for the declaration) is exported for clients that want to check payloads from other servers the same way.

## Tool annotations and the client policy gate

Every tool declares MCP `annotations` in `tools/list` so a client can gate calls by declared risk instead of prompting for everything or trusting everything: `task.get`, `escrow.quote`, `workspace.readText`, and `settlement.status` are `readOnlyHint: true` (idempotent, closed-world), `task.create` writes but is not destructive, and `task.advance` is `destructiveHint: true` because `pay`/`cancel` are irreversible. Embedder tools declare annotations at `registerTool` time; the known hint fields are type-checked fail-closed there (`readOnlyHint: "yes"` is rejected by name with `INVALID_TOOL_ANNOTATIONS`), unknown fields pass through verbatim for forward compatibility, and the stored copy cannot be mutated by the caller afterwards.

The exported client gate (`evaluateToolPolicy` / `authorizeToolCall` in `src/tool-policy.ts`) consumes those declarations the way a cautious client should. Annotations are a server's self-declaration, so missing hints resolve to the least-trusted specification defaults (not read-only, destructive, non-idempotent, open-world), never to "probably safe":

```ts
import { authorizeToolCall, evaluateToolPolicy, TOOLS } from "@toniadreal/agent-tools-mcp";

evaluateToolPolicy(TOOLS.find((t) => t.name === "task.get")!);
// { decision: "allow", reasons: ["read_only"], ... }
evaluateToolPolicy({ name: "mystery.tool" }); // no annotations declared
// { decision: "require-approval",
//   reasons: ["annotations_missing_untrusted", "destructive", "open_world", "non_idempotent"], ... }

const advance = TOOLS.find((t) => t.name === "task.advance")!;
await authorizeToolCall(advance);            // allowed: false (approval_callback_missing)
await authorizeToolCall(advance, {}, async ({ tool, reasons }) => askUser(tool, reasons));
```

Policy switches harden the gate further: `readOnlyOnly`, `denyDestructive`, `denyOpenWorld`, a per-tool `deniedTools` list, and `requireApprovalForOpenWorld` (gate read-only web tools too). A contradictory declaration (`readOnlyHint` and `destructiveHint` both true) is never auto-approved. When a server reconnects or announces `notifications/tools/list_changed`, `compareToolAnnotations(previous, current)` diffs the manifests: a tool that was read-only and now writes, gains destructive/open-world reach, loses idempotence, or drops its annotations entirely is reported as a `capability_upgrade` with `requiresReapproval: true`, so a silent risk escalation cannot ride on an earlier approval.

Honest boundary: annotations are self-declared and unverifiable by the gate. The policy layer decides whether a call may proceed or needs a human; it is not a sandbox and does not prove a tool behaves as declared. Process isolation for untrusted servers remains the embedder's job.

## Resources

Read-only context addressed by URI, served from the same engine state the tools report, so a resource read can never drift from the matching tool view. `resources/templates/list` (open, no key) advertises the three templates; `resources/list` enumerates the concrete resources for the tasks that exist right now and, like `resources/read`, requires the API key because it returns live engine data.

| URI | Returns |
| --- | --- |
| `task://<taskId>` | the task record, same payload as `task.get` |
| `settlement://<taskId>` | the settlement status, same payload as `settlement.status` |
| `audit://recent` / `audit://recent/<limit>` | recent audit records (default 50, max 1000) with ring `droppedCount` and `capacity` |

Every read returns one `application/json` content block. URI parsing is fail-closed: the scheme must be `task`, `settlement`, or `audit`, ids are a single `[A-Za-z0-9_-]` segment, and traversal or encoding tricks (`task://../audit/recent`, `task://%2e%2e%2faudit`, extra segments, query/fragment markers) are rejected with `INVALID_RESOURCE_URI` (-32602) before any lookup. A well-formed URI for a missing task returns `RESOURCE_NOT_FOUND` (-32004). Escrow quotes deliberately have no resource form: a quote is a stateless computation, not an addressable record.

```json
{"jsonrpc":"2.0","id":10,"method":"resources/read","params":{"uri":"task://task-1","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":10,"result":{"contents":[{"uri":"task://task-1","mimeType":"application/json","text":"{\"id\":\"task-1\",\"state\":\"PAID\",...}"}]}}
{"jsonrpc":"2.0","id":11,"method":"resources/read","params":{"uri":"task://../audit/recent","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":11,"error":{"code":-32602,"message":"invalid resource uri: task://../audit/recent","data":{"code":"INVALID_RESOURCE_URI","category":"INVALID_ARGUMENTS"}}}
```

## Prompts

Two parameterized templates, rendered by pure functions from engine state. `prompts/list` (open, no key) advertises them with their argument schemas; `prompts/get` requires the API key, validates arguments fail-closed (required present, string values only, unknown arguments rejected, 1000-character cap), and returns one `user` text message.

| Prompt | Arguments | Renders |
| --- | --- | --- |
| `dispute-brief` | `taskId` (required), `focus` (optional) | dispute facts from the record: state, amount, settlement, history size, next allowed events, plus an evidence/next-step instruction |
| `task-acceptance-checklist` | `taskId` (required), `reviewer` (optional) | acceptance checklist for the task's current state, ending with the next allowed events from the same transition table the engine enforces |

Rendered text is deterministic: the same engine state and arguments always produce the same prompt, byte for byte (pinned by verbatim tests). A prompt for a missing task returns `NOT_FOUND` (-32004); an unknown prompt name returns `UNKNOWN_PROMPT` (-32002).

```json
{"jsonrpc":"2.0","id":13,"method":"prompts/get","params":{"name":"dispute-brief","apiKey":"dev-key","arguments":{"taskId":"task-1","focus":"late delivery"}}}
{"jsonrpc":"2.0","id":13,"result":{"description":"Brief an agent on a task dispute: facts from the record, evidence to request, next step.","messages":[{"role":"user","content":{"type":"text","text":"Dispute brief for task task-1\nTitle: Write the MCP demo\nState: PAID\n..."}}]}}
```

## Pagination and completion

All four list methods (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`) share one cursor pagination scheme. Pass `params.pageSize` to bound a page (clamped to the server's configured maximum, `maxPageSize`, default 50; the maximum is also the default page size) and follow `result.nextCursor` until it is absent on the last page:

```json
{"jsonrpc":"2.0","id":20,"method":"tools/list","params":{"pageSize":2}}
{"jsonrpc":"2.0","id":20,"result":{"tools":[{"name":"task.create","description":"...","inputSchema":{...}},{"name":"task.advance","description":"...","inputSchema":{...}}],"nextCursor":"eyJ2IjoxLCJtIjoidG9vbHMvbGlzdCIsIm8iOjIsImYiOiI3YmVmODQ3ZDUyYjQzZWQ4In0"}}
{"jsonrpc":"2.0","id":21,"method":"tools/list","params":{"pageSize":2,"cursor":"eyJ2IjoxLCJtIjoidG9vbHMvbGlzdCIsIm8iOjIsImYiOiI3YmVmODQ3ZDUyYjQzZWQ4In0"}}
{"jsonrpc":"2.0","id":21,"result":{"tools":[{"name":"task.get","description":"...","inputSchema":{...}},{"name":"escrow.quote","description":"...","inputSchema":{...}}],"nextCursor":"eyJ2IjoxLCJtIjoidG9vbHMvbGlzdCIsIm8iOjQsImYiOiI3YmVmODQ3ZDUyYjQzZWQ4In0"}}
```

The cursor is opaque: it encodes the next offset plus a fingerprint of the full list as it stood when the cursor was issued. A tampered cursor, a cursor replayed against a different list method, or a cursor issued before the list changed (for example a task was created between `resources/list` pages) fails closed with `INVALID_CURSOR` (-32602) instead of returning a shifted page with duplicates or omissions. Invalid `pageSize`/`cursor` shapes and unknown list params return `INVALID_PARAMS` (-32602). Guarded lists still check the API key on every page; a cursor carries no authority.

`completion/complete` prefix-completes prompt arguments and resource template variables. Prompt `taskId` completes from the ids of tasks that exist right now, `dispute-brief`'s `focus` from a declared dispute-focus vocabulary (`late delivery`, `missing evidence`, `partial delivery`, `payment dispute`, `quality issue`), and `reviewer` has no candidate set, so it completes to an empty list rather than invented names. Resource template variables complete from the segments of the concrete resources that exist right now: `task://{taskId}` and `settlement://{taskId}` yield existing task ids, while `audit://recent/{limit}` yields nothing because the only concrete audit resource carries no limit segment. Results are capped (`maxCompletionValues`, default and hard ceiling 100) with `total` counting every prefix match and `hasMore` reporting whether the cap cut any:

```json
{"jsonrpc":"2.0","id":22,"method":"completion/complete","params":{"apiKey":"dev-key","ref":{"type":"ref/prompt","name":"dispute-brief"},"argument":{"name":"focus","value":"late"}}}
{"jsonrpc":"2.0","id":22,"result":{"completion":{"values":["late delivery"],"total":1,"hasMore":false}}}
{"jsonrpc":"2.0","id":23,"method":"completion/complete","params":{"apiKey":"dev-key","ref":{"type":"ref/resource","uri":"task://{taskId}"},"argument":{"name":"taskId","value":""}}}
{"jsonrpc":"2.0","id":23,"result":{"completion":{"values":["task-1"],"total":1,"hasMore":false}}}
```

Completion returns engine data (existing task ids), so it requires the per-call API key and is audited under the action of the surface it completes for (`PROMPT_GET` for prompt refs, `RESOURCE_READ` for resource refs). Unknown prompts return `UNKNOWN_PROMPT` (-32002); unknown arguments, variables, templates (`UNKNOWN_RESOURCE_TEMPLATE`), and malformed refs return -32602. `initialize` declares the `completions` capability alongside the three primitives.

## Subscriptions and list-changed notifications

`resources/subscribe` registers interest in one concrete resource URI (a template instance such as `task://task-1`, or `audit://recent[/<limit>]`); `resources/unsubscribe` drops it. Both are guarded by the API key, audited as `RESOURCE_READ`, and idempotent. A malformed URI fails with `INVALID_RESOURCE_URI` (-32602), a well-formed URI with no record with `RESOURCE_NOT_FOUND` (-32004). When a subscribed resource changes — a task advances (`task://` and `settlement://` views), or any guarded call appends to the audit ring (`audit://recent` views) — the server sends `notifications/resources/updated` carrying only the URI; the client re-reads through the normal guarded path, so a notification never carries engine data. Unsubscribed resources never push.

Registry membership changes announce list changes: creating a task sends `notifications/resources/list_changed`, and embedder registration (`server.registerTool` / `server.registerPrompt`, with matching `unregisterTool` / `unregisterPrompt` for custom entries only — built-ins cannot be shadowed or removed) sends `notifications/tools/list_changed` / `notifications/prompts/list_changed`. Registered tools and prompts run through the same audited, rate-limited, argument-validated paths as the built-ins. List-changed notifications are only sent after `initialize`; earlier ones are suppressed and counted.

Delivery needs a notification sink: the stdio entry point wires one to the same newline channel, and in-process embedders pass `clientNotification`. Without a sink the server advertises `subscribe: false, listChanged: false` and subscribe fails closed with `SUBSCRIPTIONS_UNAVAILABLE` (-32005), so the advertised capabilities always match what the process can do. A sink that throws never blocks the triggering change; delivery is counted in `server.notificationStats()` (`sent` / `failed` / `suppressed` / `subscriptions`), and `server.subscribedResources()` lists current subscriptions. Subscriptions are in-process state and are cleared by a fresh `initialize`.

```json
{"jsonrpc":"2.0","id":19,"method":"resources/subscribe","params":{"uri":"task://task-1","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":19,"result":{}}
{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"task://task-1"}}
{"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{}}
```

## Resumable session event replay

Every eligible server notification — resource updates, list changes, progress, log records, task status — is sequenced with a monotonic event id and retained in a bounded in-process ring (default 256 events, `eventStoreCapacity` option, ceiling 10000) before delivery is attempted, so notifications generated while a client is disconnected (or while no sink is wired) are not lost. The sink receives the id as `eventId` — the value a streamable-HTTP transport frames as the SSE `id:` field — and a reconnecting client reports the last id it saw:

```ts
// Client last saw event 41 before the connection dropped.
const missed = server.replayNotifications("41"); // [{ id: 42, method, params }, ...]
server.replayNotifications(42); // exactly at latest -> []
```

Replay returns exactly the events after the reported id, in order, as defensive copies with credential-shaped keys (`apiKey`, `authorization`, …) redacted. If the reported id has already been evicted from the ring, or is ahead of everything this process has issued, replay throws `EventGapError` (`EVENT_GAP`, `requiresResync: true`, with the retained window) instead of silently skipping the missing span — the client must resync in full (re-list, re-read, re-subscribe). A malformed id throws `InvalidLastEventIdError`. Notifications that were never eligible (unsubscribed URI, list change before `initialize`, a log record below the threshold, non-monotonic progress) are not events and are never stored. Replay is read-only: it re-executes no tool, re-sends no completed request's response, and does not re-deliver through the live sink. The store survives a fresh `initialize` in the same process (subscriptions do not), and `notificationStats().events` reports `retained` / `recorded` / `evicted` / `oldestId` / `latestId`, so eviction is observable rather than silent. Honest boundary: this is the transport-agnostic server half of MCP resumability — there is no streamable HTTP transport here to frame SSE `id:` fields, and the ring is process memory, not durable storage; a restart loses it and ids restart from 1.

## Progress and cancellation

A client opts into progress per request with `params._meta.progressToken` (a non-empty string or a finite number; anything else fails closed with `INVALID_PARAMS` before the tool runs). While that `tools/call` runs, the server sends `notifications/progress` carrying the same token. Built-in tools report stages on a 0–2 scale — `0` while waiting for elicitation input, `1` executing, `2` completed (a failing tool never reports `2`) — and embedder-registered handlers report their own scale through the call context (`context.reportProgress({ progress, total, message })`, a no-op returning `false` when the client sent no token). Values must increase monotonically per token: a non-increasing update is suppressed and counted in `notificationStats()`, never put on the wire, and a malformed update (negative progress, `progress` above `total`, an over-long message) throws `ProgressValidationError` in the handler and surfaces as an `INVALID_PROGRESS` tool error. Without a token the server sends no progress at all, and without a notification sink progress is suppressed and counted while the tool still runs. A token is forgotten when its request ends, so a later request may reuse it. `_meta` is accepted on every surface, so a client can send one params shape everywhere.

```json
{"jsonrpc":"2.0","id":19,"method":"tools/call","params":{"name":"escrow.quote","apiKey":"dev-key","arguments":{"amountCents":10000},"_meta":{"progressToken":"quote-1"}}}
{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"quote-1","progress":1,"total":2,"message":"executing escrow.quote"}}
{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"quote-1","progress":2,"total":2,"message":"completed escrow.quote"}}
{"jsonrpc":"2.0","id":19,"result":{"structuredContent":{"amountCents":10000,"feeBps":250,"feeCents":250,"totalCents":10250,"currency":"USD"},"isError":false}}
```

Cancellation is the mirror image: the client sends `notifications/cancelled` with `params.requestId` (and an optional `reason`) to abandon an in-flight request. Requests are registered as in flight while they run, so a cancellation that arrives while `handleLineAsync` is waiting on the elicitation round-trip marks the request cancelled — the tool then does not execute even if the user accepts the elicitation, and no response is sent for the cancelled request, as the MCP specification requires. The attempt is still audited (`REQUEST_CANCELLED`); the client's reason is not stored. Cancelling an unknown, completed, or already-cancelled id — or sending a malformed cancellation — is ignored and counted in `server.cancellationStats()` (`inFlight` / `cancelled` / `ignored`), and numeric `1` and string `"1"` are different requests. Embedder handlers can poll `context.isCancelled()` between their own steps. Cancellation is cooperative: a synchronous handler that never yields cannot be interrupted mid-run, so it takes effect where the server is actually waiting or before execution starts.

## Logging

The client controls verbosity. When a notification sink is wired, `initialize` advertises the `logging` capability and the client sets the severity threshold with `logging/setLevel`, naming one of the eight RFC 5424 levels (`debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency`). Anything else — an unknown level, a missing level, an unknown argument, a call before `initialize` — fails closed with `INVALID_PARAMS` and the current threshold stands; without a sink the capability is not advertised and `logging/setLevel` fails with `LOGGING_UNAVAILABLE` (-32006). From then on, log records at or above the threshold go out as `notifications/message` carrying `{ level, logger, data }`; records below it are filtered and counted (`logFiltered` in `server.notificationStats()`, next to `logSent` and the current `logLevel`), never put on the wire. The threshold starts at `info` and a fresh `initialize` resets it, so a reconnected client re-declares its verbosity rather than inheriting a stale session's.

Built-in tools log two structured events: the elicitation wait at `info` (`logger: "elicitation"`, the missing field names only — never the values the user is about to type) and tool execution failures at `error`, invalid arguments at `warning` (`logger: "tools/call"`, tool name and error code only — never arguments or the API key). Embedder handlers log through the call context (`context.log(level, data, logger?)`, logger defaulting to the tool name) and embedders can emit directly with `server.log(level, logger, data)`. A malformed record — unknown level, empty logger, non-JSON or circular data, or data serializing over 8192 characters — throws `LogValidationError` in the handler and surfaces as an `INVALID_LOG` tool error, so a handler cannot flood the notification channel.

```json
{"jsonrpc":"2.0","id":20,"method":"logging/setLevel","params":{"level":"warning"}}
{"jsonrpc":"2.0","id":20,"result":{}}
{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"task.get","apiKey":"dev-key","arguments":{"id":"task-999"}}}
{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"error","logger":"tools/call","data":{"event":"tool_execution_failed","tool":"task.get","code":"NOT_FOUND"}}}
{"jsonrpc":"2.0","id":21,"result":{"structuredContent":{"error":{"code":"NOT_FOUND","message":"unknown task id: task-999","category":"TOOL_EXECUTION_FAILED"}},"isError":true}}
```

## W3C Trace Context propagation

A client already inside a distributed trace sends `params._meta.traceparent` (and optionally `params._meta.tracestate`) on `tools/call`, and the call joins that trace instead of starting an orphan. The header is validated strictly (`version-traceId-parentId-flags`, lowercase hex, version `ff` forbidden, all-zero ids forbidden; a future version may append fields, version `00` may not). The server mints a child span id for the execution and links everything the call produces to it: progress and log notifications carry the child `traceparent` in their params `_meta`, the tool result (success or `isError`) returns it in its `_meta` with the propagated `tracestate`, a task-augmented call stamps the same child span on the handle and the settled result, embedder handlers read it as `context.traceContext` for downstream propagation, and the audit record carries `traceId` / `spanId` / `parentSpanId` / `sampled`. Unknown `tracestate` vendor keys pass through verbatim; a list over the W3C ceilings (32 members, 512 characters) is truncated by dropping whole members from the right and flagged `tracestateTruncated`, never cut mid-member.

```json
{"jsonrpc":"2.0","id":28,"method":"tools/call","params":{"name":"escrow.quote","apiKey":"demo-key","arguments":{"amountCents":10000},"_meta":{"progressToken":"quote-traced","traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01","tracestate":"vendor-a=abc"}}}
{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"quote-traced","progress":1,"total":2,"message":"executing escrow.quote","_meta":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-73a70e2e228798c9-01","tracestate":"vendor-a=abc"}}}
{"jsonrpc":"2.0","id":28,"result":{"structuredContent":{"amountCents":10000,"feeBps":250,"feeCents":250,"totalCents":10250,"currency":"USD"},"isError":false,"_meta":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-73a70e2e228798c9-01","tracestate":"vendor-a=abc"}}}
```

A malformed context is named, never silently dropped and never fatal: following the W3C ignore-invalid rule the request still runs, and the result `_meta` and audit record carry `INVALID_TRACE_CONTEXT` with the reason, so the client can see its trace broke at this boundary. A `tracestate` without a `traceparent` counts as malformed. The sampled flag is a marking, not a switch: `sampled=0` calls still execute and still audit (the audit log is this server's own record, not a sampled export), with `sampled: false` on the record and flags `00` on propagated headers. Trace parsing runs before authentication and rate limiting and grants nothing — an unauthenticated or over-limit call is rejected exactly as before, with its trace ids on the audit record. Honest boundary: this is context propagation and audit correlation only; no spans are exported (no OTLP) and it is not a complete OpenTelemetry implementation. The parsing and child-span helpers (`parseTraceparent`, `parseTracestate`, `extractTraceContext`, `childTraceContext`) are exported for embedders building the same propagation on their side.

## Idempotency keys

An agent that retries a tool call after a timeout cannot tell whether the first attempt executed. Sending `params._meta.idempotencyKey` makes the retry safe: the first successful result is recorded under the key, scoped to the authenticated caller (API-key fingerprint, or OAuth principal) and the tool name, and a retry with the same key and the same arguments replays the recorded result instead of re-executing side effects. Argument key order does not matter; progress tokens and trace context are per-attempt metadata and never make a retry a different operation. The result `_meta` marks every keyed call with `idempotencyKeyFingerprint` and `idempotencyReplayed` (`false` for the executing attempt, `true` for a replay):

```json
{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"task.create","apiKey":"demo-key","arguments":{"title":"Charge once","amountCents":4200},"_meta":{"idempotencyKey":"demo-charge-1"}}}
{"jsonrpc":"2.0","id":30,"result":{"structuredContent":{"id":"task-3","title":"Charge once","state":"DRAFT","amountCents":4200,"currency":"USD","history":[{"seq":1,"event":"create","from":null,"to":"DRAFT"}]},"isError":false,"_meta":{"idempotencyKeyFingerprint":"sha256:4a06c556f995f231","idempotencyReplayed":false}}}
{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"task.create","apiKey":"demo-key","arguments":{"title":"Charge once","amountCents":4200},"_meta":{"idempotencyKey":"demo-charge-1"}}}
{"jsonrpc":"2.0","id":31,"result":{"structuredContent":{"id":"task-3","title":"Charge once","state":"DRAFT","amountCents":4200,"currency":"USD","history":[{"seq":1,"event":"create","from":null,"to":"DRAFT"}]},"isError":false,"_meta":{"idempotencyKeyFingerprint":"sha256:4a06c556f995f231","idempotencyReplayed":true}}}
{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{"name":"task.create","apiKey":"demo-key","arguments":{"title":"Charge twice","amountCents":4200},"_meta":{"idempotencyKey":"demo-charge-1"}}}
{"jsonrpc":"2.0","id":32,"error":{"code":-32013,"message":"idempotency key was already used for a different task.create call; mint a new key for a new operation","data":{"code":"IDEMPOTENCY_KEY_REUSE","category":"TOOL_EXECUTION_FAILED"}}}
```

(Real output from `npm run demo`, `content` text block elided.) The same key with different arguments — or the same key switched between synchronous and task-augmented execution — is refused with `IDEMPOTENCY_KEY_REUSE` (-32013): a key names one operation. A retry that arrives while the first attempt is still executing is refused with `IDEMPOTENCY_IN_FLIGHT` (-32014) rather than queued or duplicated, and a malformed key (not 1–128 characters of `[A-Za-z0-9._~:-]` starting alphanumeric) fails with `INVALID_IDEMPOTENCY_KEY` (-32602) instead of being silently ignored. Only success is recorded: a failed attempt (domain error, invalid arguments, rate limit, full task registry) releases its key, so a corrected or later retry may execute. Authentication runs before the store is consulted, so an unauthenticated attempt can neither replay a recorded result nor poison a key, and a replay spends no rate-limit quota — only an executing call does.

For a task-augmented call the recorded result is the task handle: the key binds to the issued task id before the handler runs, so a retry replays the same handle (with its current status while retained) instead of starting a second task, whatever the handler's outcome; the settled `tasks/result` carries the same idempotency marking. Embedder handlers read the key as `context.idempotencyKey` and may forward it downstream; a handler only ever runs for the first attempt under a key.

Records expire `idempotencyTtlMs` after completion (default 24 hours, ceiling 7 days; expiring exactly at the deadline counts as expired, and replay does not extend the TTL), and the store is bounded by `maxIdempotencyKeys` (default 1000): admitting a new key past capacity evicts the oldest completed record, counted in `server.idempotencyStats()` and named on the admitting call's audit record (`idempotencyEvicted`), while a store full of in-flight reservations refuses new keyed work with `IDEMPOTENCY_STORE_FULL` (-32015) instead of executing it unrecorded. Every keyed attempt audits its `idempotencyKeyFingerprint` and `idempotencyStatus` (`executed` / `replayed` / `reuse_rejected` / `in_flight_rejected` / `store_full_rejected` / `released`); the key itself is never stored. Honest boundary: the store is process memory — a restart or a second replica forgets every key, so this deduplicates retries against one process and is not a distributed exactly-once guarantee. The store (`IdempotencyStore`, plus `parseIdempotencyKey` / `fingerprintIdempotencyKey`) is exported for embedders building the same deduplication on their side.

## Metrics and Prometheus exposition

Every audit record also feeds an in-process metrics registry, so tool health is alertable without shipping the audit ring anywhere first. Per tool (and per protocol surface) the registry keeps call counters by classified outcome and `kind` — `executed`, `replayed` (an idempotency replay: counted, but excluded from the latency histogram because it did not execute and its near-zero duration must not flatter the tool), and `cancelled` (`REQUEST_CANCELLED` / `TASK_CANCELLED` / `ELICITATION_CANCELLED`, named instead of blending into generic failures) — plus a latency histogram (default buckets 1ms–10s, `le` semantics: an observation exactly at a bound lands in that bound). Error rate is computed over non-replay calls only, and a tool with no non-replay calls reports `errorRate: null` rather than an invented 0.

```text
mcp_tool_calls_total{action="TOOL_CALL",kind="executed",outcome="SUCCESS",tool="task.create"} 3
mcp_tool_calls_total{action="TOOL_CALL",kind="executed",outcome="TOOL_EXECUTION_FAILED",tool="task.create"} 1
mcp_tool_calls_total{action="TOOL_CALL",kind="replayed",outcome="SUCCESS",tool="task.create"} 1
mcp_tool_call_duration_seconds_bucket{action="TOOL_CALL",kind="executed",le="0.001",tool="task.create"} 3
mcp_tool_call_duration_seconds_bucket{action="TOOL_CALL",kind="executed",le="+Inf",tool="task.create"} 4
mcp_tool_call_duration_seconds_count{action="TOOL_CALL",kind="executed",tool="task.create"} 4
mcp_metrics_overflowed_observations_total 0
mcp_metrics_series 45
```

(Real excerpt from `npm run demo`, whose full run aggregates 35 audited calls into 45 series; `task.create` shows 5 calls, 1 replay, error rate 0.25, and a histogram count of 4 — the replay is not in the latency numbers.) `server.exportMetricsPrometheus()` returns Prometheus text exposition (HELP/TYPE per family, cumulative buckets with `le` in seconds, `+Inf` equal to `_count`) for the embedder to serve from its own `/metrics` route; `server.metricsSnapshot()` returns the same aggregates as data.

Label cardinality is bounded by construction. Only `tool` / `action` / `outcome` / `kind` labels are emitted by default; extra label keys must be allowlisted (`metrics: { allowedLabelKeys: ["region"] }`) and anything else fails closed with `METRICS_LABEL_NOT_ALLOWED` instead of silently creating a dimension. Distinct series are hard-capped (`maxSeries`, default 256): once the cap is reached, calls for tools with no series yet fold into the `__overflow__` tool bucket — counted in `mcp_metrics_overflowed_observations_total`, with outcome and kind accounting preserved — so a tool-name flood cannot blow up the scrape and nothing is dropped silently. Malformed observations (negative or non-finite duration, unknown outcome, the reserved `__overflow__` name) fail closed. Configure via `metrics: { maxSeries, latencyBucketsMs, allowedLabelKeys }`, disable with `metrics: false`; the registry (`MetricsRegistry`) is exported for embedders aggregating their own observations. Honest boundary: aggregation is process memory — a restart resets every counter (Prometheus `rate()` handles resets) — and this package runs no Prometheus server and no HTTP endpoint; serving the exposition is the embedder's route, exactly like the OAuth metadata document.

## Bounded inbound queue and backpressure

Rate limiting bounds how often a credential may call; it does not bound how many calls execute at once, so a slow handler plus a retrying agent fleet could pile work up without limit behind it. Executing tool calls therefore hold a slot under three caps at once — global in-flight (default 64), per-tool in-flight (32), and per-principal in-flight (32, keyed by the credential fingerprint or OAuth principal, so one caller cannot occupy every slot and starve the rest). Behind the slots sits a bounded waiting room (default 128 positions, 5000ms maximum wait). A synchronous call cannot block, so when no slot is free it fails fast; a task-augmented call may wait in the queue with its handle issued immediately, and its handler starts only on promotion:

```json
{"jsonrpc":"2.0","id":41,"result":{"task":{"taskId":"mcp-task-2-55b7b5bc9054","status":"working","createdAt":"2027-01-02T15:37:55.222Z","lastUpdatedAt":"2027-01-02T15:37:55.222Z","ttl":300000,"pollInterval":1000}}}
{"jsonrpc":"2.0","id":42,"error":{"code":-32016,"message":"server overloaded: no execution slot for escrow.quote (global cap saturated); retry after 250ms","data":{"code":"SERVER_OVERLOADED","category":"RATE_LIMITED","retryAfterMs":250,"limit":"global"}}}
{"jsonrpc":"2.0","id":43,"error":{"code":-32017,"message":"queued report.build call waited 50ms without a slot; the handler never ran, retry later","data":{"code":"QUEUE_WAIT_TIMEOUT","category":"RATE_LIMITED"}}}
```

(Real output with `backpressure: { maxInFlight: 1, maxQueueLength: 1, queueWaitTimeoutMs: 50, retryAfterMs: 250 }`: the first `report.build` task holds the only slot, the second queues, the synchronous `escrow.quote` is refused by name with the saturated cap in `error.data.limit` (`global` / `per_tool` / `per_principal` / `queue_full` / `queue_ahead`) and a `retryAfterMs` hint, and the queued task's wait expires — `tasks/result` answers `QUEUE_WAIT_TIMEOUT` and its handler never ran.) Saturation refuses instead of queueing unboundedly: a task-augmented call that finds the waiting room full is refused with `SERVER_OVERLOADED` before any handle is issued. Cancelling or expiring a queued task releases its waiting position immediately, and a cancelled waiter's handler never runs.

Fairness is pinned: a new arrival takes a slot immediately only when the waiting room is empty (nobody jumps the queue), waiters promote in arrival order, and a waiter capped on its own per-tool or per-principal axis is skipped rather than head-of-line-blocking unrelated tools behind it. Admission order against the other guards is also pinned — auth, declaration verdicts, idempotency, rate limit, then queue admission, then task-registry creation — so an idempotency replay or a rate-limited call spends no slot, and an overloaded keyed call releases its idempotency reservation so the same key may execute on retry. Configure via `backpressure: { maxInFlight, maxInFlightPerTool, maxInFlightPerPrincipal, maxQueueLength, queueWaitTimeoutMs, retryAfterMs }` (`maxQueueLength: 0` means never wait), disable with `backpressure: false`; malformed values fail closed at construction. `server.backpressureStats()` reports in-flight, queue depth, refusals, wait timeouts, cancelled waiters, and peaks, and the Prometheus exposition carries `mcp_backpressure_in_flight`, `mcp_backpressure_queued`, and refusal/timeout/cancellation counters with no per-principal labels. The queue (`BoundedInboundQueue`) is exported for embedders. Honest boundary: this is a process-local queue — it bounds one server process and is not distributed rate limiting; a second replica has its own slots.

## Long-running tasks

A tool call that may take a while can run as a task instead of blocking the request. The client adds `params.task` (optionally `{ "ttl": <milliseconds> }`) to `tools/call` and immediately receives a task handle; the tool — built-in or an `async` embedder handler — runs in the background while the client polls:

```json
{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"escrow.quote","apiKey":"dev-key","arguments":{"amountCents":25000},"task":{"ttl":60000}}}
{"jsonrpc":"2.0","id":22,"result":{"task":{"taskId":"mcp-task-1-dfe03fc1c396","status":"working","createdAt":"2026-12-28T07:36:58.334Z","lastUpdatedAt":"2026-12-28T07:36:58.334Z","ttl":60000,"pollInterval":1000}}}
{"jsonrpc":"2.0","id":23,"method":"tasks/result","params":{"taskId":"mcp-task-1-dfe03fc1c396","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":23,"error":{"code":-32008,"message":"task mcp-task-1-dfe03fc1c396 is still working; poll tasks/get instead of blocking on tasks/result","data":{"code":"TASK_NOT_READY","category":"TOOL_EXECUTION_FAILED"}}}
{"jsonrpc":"2.0","method":"notifications/tasks/status","params":{"taskId":"mcp-task-1-dfe03fc1c396","status":"completed","createdAt":"2026-12-28T07:36:58.334Z","lastUpdatedAt":"2026-12-28T07:36:58.335Z","ttl":60000,"pollInterval":1000}}
{"jsonrpc":"2.0","id":24,"method":"tasks/get","params":{"taskId":"mcp-task-1-dfe03fc1c396","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":24,"result":{"taskId":"mcp-task-1-dfe03fc1c396","status":"completed","createdAt":"2026-12-28T07:36:58.334Z","lastUpdatedAt":"2026-12-28T07:36:58.335Z","ttl":60000,"pollInterval":1000}}
{"jsonrpc":"2.0","id":25,"method":"tasks/result","params":{"taskId":"mcp-task-1-dfe03fc1c396","apiKey":"dev-key"}}
{"jsonrpc":"2.0","id":25,"result":{"content":[{"type":"text","text":"{\"amountCents\":25000,\"feeBps\":250,\"feeCents\":625,\"totalCents\":25625,\"currency\":\"USD\"}"}],"structuredContent":{"amountCents":25000,"feeBps":250,"feeCents":625,"totalCents":25625,"currency":"USD"},"isError":false}}
```

(Real output from `npm run demo`; task ids carry a random suffix.) Status moves `working → completed | failed | cancelled`. `tasks/result` replays exactly what the synchronous call would have returned — the tool result on success, the `isError` tool result on a domain failure, the JSON-RPC error on an argument-shape failure — and never blocks: a working task fails closed with `TASK_NOT_READY` (-32008), so the caller polls `tasks/get` (the handle's `pollInterval` suggests the cadence) instead of hanging a request. Terminal transitions also push `notifications/tasks/status` with the full task object when a notification sink is wired; without one, polling still works, which is why `initialize` always advertises `tasks: { list, cancel, requests: { tools: { call } } }`.

Each tool declares whether it may run this way (`execution.taskSupport` in `tools/list`): the built-ins are `optional`, embedder tools default to `forbidden` when undeclared (as the MCP specification prescribes) and opt in with `optional` or `required` at registration. A task-augmented call to a `forbidden` tool fails with `TASK_NOT_SUPPORTED` and a synchronous call to a `required` tool with `TASK_REQUIRED` (both -32602), in both cases before anything runs or any handle is created. An `async` embedder handler only runs under task-augmented execution; a synchronous call to it fails closed with `ASYNC_TOOL_REQUIRES_TASK` before the handler body runs. Progress tokens and log records from the handler keep flowing for the task's whole life, not just the creating request, and elicitation still happens before a task is created (a declined elicitation creates no task).

`tasks/cancel` abandons a working task: the status flips to `cancelled` immediately, the handler's `context.signal` aborts (the same cooperative signal `notifications/cancelled` drives for ordinary requests; cancelling the creating request's id after the handle was returned is an ignored no-op), and a handler that ignores the signal and finishes anyway has its result discarded and counted in `server.taskStats()` — the cancelled status never flips back. `tasks/result` on a cancelled task returns `TASK_CANCELLED` (-32010); cancelling a terminal task is idempotent and returns it unchanged. `tasks/list` pages retained handles oldest-first with the shared cursor scheme.

The `ttl` is the retention window from creation, covering both the working period and how long the finished result stays fetchable. The client may request one; the server clamps it to its ceiling (one hour; default five minutes, configurable via `taskTtlMs` / `taskPollIntervalMs` / `maxTasks`) and reports the actual value on the handle. Expiry is lazy and fail-closed: the first task operation at or past the deadline removes the record, aborts a still-working handler, and remembers a bounded tombstone so later lookups answer `TASK_EXPIRED` (-32009) instead of pretending the task never existed (`TASK_NOT_FOUND`, -32007, is for ids never issued). The registry is bounded (`maxTasks`, default 1000); a full registry of unexpired tasks refuses new work with `TASK_REGISTRY_FULL` (-32011) instead of growing without limit. Every `tasks/*` method requires the API key, shares the rate-limit bucket (polling counts), and is audited under `MCP_TASK`; the original `tools/call` is audited once, when the task settles, is cancelled, or expires, with its true outcome and duration. Tasks survive a fresh `initialize` in the same process, so a reconnected client can keep polling by handle.

## Elicitation, roots, and sampling

Three MCP client features are negotiated from the `capabilities` the client declares in `initialize`, and both fail closed when undeclared: the server never sends `elicitation/create` to a client that did not declare elicitation form support (a bare `elicitation: {}` counts, as does `elicitation: { form: {} }`; `elicitation: { url: {} }` alone does not), never sends `roots/list` to a client that did not declare `roots`, and never sends `sampling/createMessage` to a client that did not declare `sampling`.

**Elicitation.** `server.elicit(message, requestedSchema)` asks the user for structured input. The requested schema is restricted to the flat primitive subset MCP elicitation uses — string (optional `enum`/`minLength`/`maxLength`/`pattern`), number/integer (optional `minimum`/`maximum`), boolean, plus a `required` list — and anything outside it (nested objects, arrays, unknown keywords) is rejected with `ELICITATION_INVALID_SCHEMA` before anything is sent. The client's answer is then re-validated against the schema that was sent, because the client is not trusted to have enforced it: accept content with a missing required field, an undeclared field, or a violated constraint returns `ELICITATION_INVALID_RESPONSE`, and decline/cancel must not carry content. A client that never answers hits `ELICITATION_TIMEOUT` (`clientRequestTimeoutMs`, default 120000).

The wired-up use is `handleLineAsync` (what the stdio entry point runs): a `task.create` call missing `title` and/or `amountCents` elicits exactly the missing fields, merges the accepted values, and runs through the normal audited, rate-limited path. Auth is verified before the user is prompted, so an unauthenticated call never elicits. Decline/cancel returns a tool error (`ELICITATION_DECLINED` / `ELICITATION_CANCELLED`) and the tool never executes:

```json
{"jsonrpc":"2.0","id":17,"method":"tools/call","params":{"name":"task.create","apiKey":"dev-key","arguments":{}}}
{"jsonrpc":"2.0","id":"srv-1","method":"elicitation/create","params":{"message":"task.create is missing title and amountCents; please provide them.","requestedSchema":{"type":"object","properties":{"title":{"type":"string","title":"Task title","minLength":1,"maxLength":200},"amountCents":{"type":"integer","title":"Amount (cents)","minimum":0}},"required":["title","amountCents"]}}}
{"jsonrpc":"2.0","id":"srv-1","result":{"action":"accept","content":{"title":"Write the launch post","amountCents":12500}}}
{"jsonrpc":"2.0","id":17,"result":{"content":[{"type":"text","text":"{\"id\":\"task-1\",\"title\":\"Write the launch post\",...}"}],"structuredContent":{"id":"task-1","title":"Write the launch post","amountCents":12500,"state":"DRAFT"},"isError":false}}
```

**Roots.** `server.listRoots()` fetches `roots/list` once and caches it; `notifications/roots/list_changed` (and a fresh `initialize`) invalidates the cache. Every root must be a local `file://` URI — remote schemes, non-local hosts, and undecodable paths are rejected with `ROOTS_INVALID_RESPONSE` rather than silently widening scope. The `workspace.readText` tool is scoped to those roots: relative paths resolve against the first root, `..` traversal out of every root is refused (`PATH_OUTSIDE_ROOTS`), and the file's realpath is re-checked against the roots' realpaths so a symlink inside a root cannot point the read outside it. With no roots fetched the tool refuses everything (`ROOTS_NOT_AVAILABLE`). Reads are capped (`maxBytes`, default and ceiling 65536; `WORKSPACE_FILE_TOO_LARGE` above it).

**Sampling.** `server.sample(request)` asks the client's model for a completion via `sampling/createMessage`. The supported subset is text-only: 1–64 user/assistant text messages (32 KiB each), a required `maxTokens` (1–100000), optional `systemPrompt`, `includeContext` (`none`/`thisServer`/`allServers`), `temperature` (0–2), up to 16 `stopSequences`, and `modelPreferences` (up to 8 name hints, cost/speed/intelligence priorities in 0–1). Anything outside it — image/audio content, tool-use sampling, unknown keywords — is rejected with `SAMPLING_INVALID_REQUEST` before anything is sent. The reply is re-validated before it reaches the caller: assistant role, a named model, and text-only content (one block or an array, joined into `text`), else `SAMPLING_INVALID_RESPONSE`; a client that never answers hits `SAMPLING_TIMEOUT`.

All three round-trips are audited (`ELICITATION` labeled `elicitation:create:<accept|decline|cancel|error>`, `ROOTS_LIST` labeled `roots/list`, `SAMPLING` labeled `sampling:createMessage:<model|error>`) with hashes only — the requested-schema hash, a hash of the root URIs, and the sampling-request hash. User input, root paths, prompts, and completions never enter the audit log.

## OAuth bearer authorization

For remote deployments the server can act as an OAuth 2.0 resource server, the shape the MCP authorization specification expects: it publishes RFC 9728 protected-resource metadata, challenges unauthenticated HTTP requests with `WWW-Authenticate`, validates bearer tokens, and enforces per-tool scopes before anything runs. It is not an authorization server — it issues no tokens and talks to no identity provider. The embedder injects a synchronous `validateToken` callback (local JWT verification against pinned keys, or a cached introspection result) returning the token's claims; this layer then owns the checks that must not drift: audience must name this resource exactly, expiry is enforced against the server clock (expiring exactly now is expired), an issuer claim must be a configured authorization server, and granted scopes are parsed fail-closed.

```ts
const server = new McpServer({
  oauth: {
    resource: "https://mcp.example.com/mcp",
    authorizationServers: ["https://auth.example.com"],
    scopesSupported: ["task:read", "task:write", "escrow:quote", "workspace:read"],
    validateToken: (token) => verifyJwtSomehow(token), // claims or null
  },
});
server.protectedResourceMetadata();
// {"resource":"https://mcp.example.com/mcp","authorization_servers":["https://auth.example.com"],"scopes_supported":["task:read","task:write","escrow:quote","workspace:read"],"bearer_methods_supported":["header"]}
server.authorizeHttpRequest(undefined, ["task:write"]);
// {"authorized":false,"status":401,"code":"MISSING_TOKEN",...,"wwwAuthenticate":"Bearer resource_metadata=\"https://mcp.example.com/.well-known/oauth-protected-resource/mcp\", scope=\"task:write\""}
```

An HTTP layer serves the metadata document at the well-known location, answers `authorizeHttpRequest` denials with their status and `WWW-Authenticate` header, and forwards a presented token into dispatch as the request auth context — `server.handleLine(line, { authorization: req.headers.authorization })` — so the token never travels inside the JSON-RPC body. A presented token must validate on its own: it never falls back to the API key, so an expired or under-scoped token cannot ride on a second credential. The three denial shapes a client must handle differently stay distinct: no token is a 401 discovery challenge, an invalid/expired/wrong-audience/wrong-issuer token is a named 401 (`INVALID_TOKEN`, `TOKEN_EXPIRED`, `AUDIENCE_MISMATCH`, `ISSUER_MISMATCH`, `TOKEN_NOT_YET_VALID`), and a genuine token missing a tool's scope is a 403 `INSUFFICIENT_SCOPE` (-32012) naming the missing scopes, with the tool never executed:

```json
{"jsonrpc":"2.0","id":27,"method":"tools/call","params":{"name":"task.create","arguments":{"title":"OAuth task","amountCents":700}}}
{"jsonrpc":"2.0","id":27,"error":{"code":-32012,"message":"bearer token is missing required scope: task:write","data":{"code":"INSUFFICIENT_SCOPE","category":"AUTH_FAILED","httpStatus":403,"wwwAuthenticate":"Bearer resource_metadata=\"https://mcp.example.com/.well-known/oauth-protected-resource/mcp\", scope=\"task:write\", error=\"insufficient_scope\"","requiredScopes":["task:write"],"missingScopes":["task:write"]}}}
```

(Real output from `npm run demo`, where the read-only token is refused and the `task:write` token then creates the task.) `tools/list` with a genuine token is filtered to the tools its scopes may call; without a token it stays open discovery, and a forged token is refused rather than silently downgraded to the open list. Bearer auth guards every surface the API key guards (resources, prompts, completion, tasks), rate limiting buckets by principal, and audit records carry `authMethod`, `principal`, granted `scopes`, and the `scopeDecision` — never the token, in any form. Embedder tools declare `requiredScopes` at registration; a scope missing from `scopesSupported` (including a built-in tool's scope at construction) fails closed instead of advertising a tool no token could ever call. Malformed configuration — non-HTTPS resource (HTTP is allowed on localhost only), empty authorization servers, duplicate or malformed scopes — throws `OAuthConfigError` at construction.

## Auth and errors

`initialize`, `ping`, `tools/list`, `resources/templates/list`, and `prompts/list` are open for discovery; they carry no engine data. Every call that returns engine data (`tools/call`, `resources/list`, `resources/read`, `resources/subscribe`, `resources/unsubscribe`, `prompts/get`, `completion/complete`, `tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list`) must carry `params.apiKey` matching the server's key (set via `--api-key` or `AGENT_TOOLS_API_KEY`), compared in constant time (SHA-256 digests + `timingSafeEqual`). A missing or wrong key returns a JSON-RPC error and nothing is executed or read. When OAuth is configured, a bearer token forwarded in the request auth context is an alternative credential with per-tool scope enforcement (above); presenting one disables the API-key fallback for that request. A server started without a key rejects every guarded call. The `initialize` result declares all three primitives plus completion and long-running tasks: `tools`, `resources`, `prompts`, `completions`, and `tasks`, with `subscribe`/`listChanged` (and the `logging` capability) reading `true`/present exactly when a notification sink is wired (the stdio entry point wires one) and `false`/absent otherwise; `tasks` is always declared because polling needs no sink.

Every `tools/call` failure is classified into one of five categories (exported as `TOOL_ERROR_TAXONOMY`), so an agent can branch on the category without parsing messages. Every error also carries a named code in `error.data.code`, and tool-call errors carry the category in `error.data.category`:

| Category | Code | JSON-RPC | When |
| --- | --- | --- | --- |
| `AUTH_FAILED` | `UNAUTHORIZED` | -32001 | missing or incorrect API key |
| `UNKNOWN_TOOL` | `UNKNOWN_TOOL` | -32002 | `tools/call` for a tool that does not exist |
| `INVALID_ARGUMENTS` | `INVALID_PARAMS` | -32602 | argument shape errors (missing/wrong-typed/unknown fields, missing tool name) |
| `TOOL_EXECUTION_FAILED` | domain code (below) | — (tool result) | the tool ran and the domain rejected it |
| `RATE_LIMITED` | `RATE_LIMITED` | -32003 | the key's token bucket is empty; `error.data.retryAfterMs` says when to retry |
| `RATE_LIMITED` | `SERVER_OVERLOADED` | -32016 | every execution slot (and queue position) is taken; `error.data.limit` names the saturated cap, `retryAfterMs` the retry hint |
| `RATE_LIMITED` | `QUEUE_WAIT_TIMEOUT` | -32017 | a queued task-augmented call waited too long for a slot; the handler never ran |

Protocol-level errors outside `tools/call` keep their own codes: `PARSE_ERROR` (-32700, line is not valid JSON), `INVALID_REQUEST` (-32600, not a JSON-RPC 2.0 request object, batch arrays included), and `METHOD_NOT_FOUND` (-32601, unknown method). Resource, prompt, pagination, and completion failures reuse the five categories above with surface-specific wire codes: `INVALID_CURSOR` (-32602, `INVALID_ARGUMENTS`) for tampered, stale, or cross-list cursors, `UNKNOWN_RESOURCE_TEMPLATE` (-32602, `INVALID_ARGUMENTS`) for completion against an undeclared template, `INVALID_RESOURCE_URI` (-32602, `INVALID_ARGUMENTS`) for malformed or traversal URIs, `RESOURCE_NOT_FOUND` (-32004, `TOOL_EXECUTION_FAILED`) for a well-formed URI with no record, `UNKNOWN_PROMPT` (-32002, `UNKNOWN_TOOL`) for an unknown prompt name, and `NOT_FOUND` (-32004, `TOOL_EXECUTION_FAILED`) when a prompt references a missing task, `SUBSCRIPTIONS_UNAVAILABLE` (-32005, `TOOL_EXECUTION_FAILED`) when subscribe is called without a notification sink, `PROMPT_RENDER_FAILED` (-32603, `TOOL_EXECUTION_FAILED`) when an embedder-registered prompt renderer throws or returns a non-string, and the task-surface codes `TASK_NOT_FOUND` (-32007), `TASK_NOT_READY` (-32008), `TASK_EXPIRED` (-32009), `TASK_CANCELLED` (-32010), and `TASK_REGISTRY_FULL` (-32011), all `TOOL_EXECUTION_FAILED`, plus `INSUFFICIENT_SCOPE` (-32012, `AUTH_FAILED`, HTTP 403) and the named bearer-token 401 codes (`MISSING_TOKEN`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, `TOKEN_NOT_YET_VALID`, `AUDIENCE_MISMATCH`, `ISSUER_MISMATCH`, `OAUTH_NOT_CONFIGURED`) when OAuth bearer authorization is in play, plus `TASK_NOT_SUPPORTED` / `TASK_REQUIRED` (-32602, `INVALID_ARGUMENTS`) for taskSupport mismatches, and the idempotency verdicts `IDEMPOTENCY_KEY_REUSE` (-32013), `IDEMPOTENCY_IN_FLIGHT` (-32014), and `IDEMPOTENCY_STORE_FULL` (-32015), all `TOOL_EXECUTION_FAILED`, plus `INVALID_IDEMPOTENCY_KEY` (-32602, `INVALID_ARGUMENTS`) for a malformed key. Unlike domain tool failures, these are delivered as JSON-RPC errors, matching how MCP clients expect resource and prompt reads to fail.

Domain failures (illegal transition, unknown task id, invalid amounts) are returned as MCP tool errors: a normal result with `isError: true` and the named code (`INVALID_TRANSITION`, `NOT_FOUND`, `VALIDATION`) plus `category: "TOOL_EXECUTION_FAILED"` in `structuredContent`. Malformed input never crashes the process; messages without an `id` are treated as notifications and never answered.

## Audit log and rate limiting

Every guarded attempt — tool call, resource read, prompt get, completion; success, auth failure, unknown name, bad arguments, domain failure, rate-limited — appends one structured audit record: timestamp, action class (`TOOL_CALL`, `RESOURCE_READ`, `PROMPT_GET`, `ELICITATION`, `ROOTS_LIST`, `SAMPLING`, or `MCP_TASK`), key fingerprint (`sha256:` + first 16 hex of the key's SHA-256; the plaintext key is never stored), auth method (`api-key` or `oauth-bearer`, with the OAuth `principal`, granted `scopes`, and `scopeDecision` for bearer calls — never the token), target label (tool or prompt name, `resources/list` / `resources/subscribe` / `resources/unsubscribe` / `resource:<scheme>`, or `completion:prompt:<name>` / `completion:resource:<uriTemplate>`, or the `tasks/*` method name; resource and task ids are never stored), a SHA-256 hash of the canonicalized arguments (argument values are never stored), the classified outcome, the call duration, and — when the call carried a W3C trace context — its `traceId` / `spanId` / `parentSpanId` / `sampled` (or `traceContextError: "INVALID_TRACE_CONTEXT"` when the sent context was malformed), and — when the call carried an idempotency key — its `idempotencyKeyFingerprint` and `idempotencyStatus` (the key itself is never stored). A real record from `npm run demo`:

```json
{"action":"TOOL_CALL","at":"2026-12-21T04:37:02.064Z","keyFingerprint":"sha256:c48a01f49fd0f2cc","tool":"task.create","argsHash":"sha256:8471c39cf1090923836c28665049fea3e4aecc27500a55db61683a4b2442bae3","outcome":"SUCCESS","durationMs":2,"seq":1}
```

Records live in a bounded ring (default capacity 1000, oldest evicted first, evictions counted in `auditLog.droppedCount`). Read them with `server.auditEntries()` or export NDJSON with `server.exportAuditNdjson()`; the demo prints the export at the end of its run.

Authenticated calls pass a per-key token-bucket rate limiter before anything runs or is read (default: burst 60, refill 10/second; configure via `rateLimit: { capacity, refillPerSecond }`, or `rateLimit: false` to disable). Tool calls, resource reads, subscriptions, prompt gets, completions, and task polls share the same per-key bucket. The check runs after authentication, so failed key attempts never consume a valid key's quota, and before execution, so an over-limit call returns `RATE_LIMITED` with `retryAfterMs` and does not run. Each key fingerprint gets its own bucket.

## Design notes

- **Integer cents everywhere.** No floats touch money; the escrow fee uses integer ceiling math, `ceil(amountCents * feeBps / 10000)`, so a quote never under-collects.
- **Defensive copies.** Tool results are copies; mutating a returned task cannot corrupt the store. Audit entries are copies too.
- **Audit without secrets.** Records carry key fingerprints and argument hashes, never plaintext keys or argument values, so the log is safe to export and inspect.
- **Self-contained engine.** The task/escrow semantics mirror the author's [dataquest-task-lifecycle](https://github.com/ToniAdreal/dataquest-task-lifecycle) and [escrow-state-machine-ts](https://github.com/ToniAdreal/escrow-state-machine-ts), reimplemented here without cross-repo imports so this server stays a single installable unit.

## Honest boundaries

- **In-memory only.** State lives in the server process; restarting loses every task. No persistence, no multi-connection sharing — one stdio client per process.
- **Audit and rate limiting are per-process.** The audit ring is observability for one process, not a persistent SIEM: export NDJSON and ship it elsewhere if you need retention or tamper evidence. Rate-limit buckets reset on restart and are not shared across processes; the limiter runs after authentication, so it does not throttle credential-guessing attempts (those are audited as `AUTH_FAILED` with the presented key's fingerprint).
- **Per-call API key is a demo-grade guard.** Standard MCP clients do not send a per-call `apiKey`, so out of the box this server is best driven by custom agent harnesses or the Inspector's manual calls. It demonstrates the auth *shape* (constant-time check, fail-closed, no execution on rejection), not a production auth story. The OAuth bearer layer is the production-shaped path, with its own boundary: there is no bundled HTTP transport and no identity provider — the embedder serves the metadata document, terminates HTTP, and supplies token verification (synchronous, so JWT verification or cached introspection; a live introspection round-trip per request needs caching in front of the callback).
- **Protocol subset.** All three MCP primitives are implemented (`tools/*`, `resources/list`, `resources/templates/list`, `resources/read`, `resources/subscribe`, `resources/unsubscribe`, `prompts/list`, `prompts/get`) plus `completion/complete`, `logging/setLevel` with severity-filtered `notifications/message` log records, long-running tasks (task-augmented tool calls, `tasks/get`/`result`/`cancel`/`list`, status notifications, TTL expiry), cursor pagination on every list, list-changed and progress notifications, cooperative request cancellation, and capability-negotiated elicitation/roots/sampling (text-only subset), but there is no URL-mode elicitation, and no streamable HTTP transport. The tasks surface is a documented subset of the MCP tasks specification: `tasks/result` never blocks (`TASK_NOT_READY` instead of waiting), there is no `input_required` state because no tool elicits mid-task, expiry is enforced lazily on the next task operation rather than by a background timer, and the registry is in-process memory — tasks die with the process and are not shared across connections, though a reconnected client can keep polling a handle in the same process. Progress is reported for `tools/call` only, and cancellation cannot interrupt a synchronous handler mid-run — it lands where the server waits (the elicitation round-trip) or before execution. Subscriptions are in-process and per-session: they die with the process, a fresh `initialize` clears them, and a notification carries only the changed URI — the client must re-read to see new state. The log threshold is likewise per-session in-process state (default `info`, reset by a fresh `initialize`, nothing persisted), and log records are fire-and-forget notifications — a client that needs durable logs must collect them itself. Elicitation is form-mode only over the supported schema subset, and `workspace.readText` is read-only, size-capped, and scoped to roots the client declared — it is a demonstration of root scoping, not a general filesystem tool. Protocol version is pinned to `2024-11-05`; `outputSchema`/`structuredContent` enforcement follows the structured-output shape newer MCP revisions define, over a documented JSON Schema subset (`type`/`enum`/`const`, `properties`/`required`/`additionalProperties`, `items` with size bounds, numeric and string bounds with `pattern`, `allOf`/`anyOf`/`oneOf`): a schema using a keyword outside the subset (for example `format` or `$ref`) is refused at registration rather than advertised unenforced, so full JSON Schema documents need trimming to the subset first. Resources are in-process snapshots: an `audit://recent` read returns the ring as of the read, excluding the audit record that read itself appends.
- **Pagination is in-process offset encoding, not a session.** Cursors page over the list as it stands at call time; the embedded fingerprint detects a list that changed between pages (fail-closed `INVALID_CURSOR`) but is an integrity check, not a signature — anyone who can see the list can recompute it, and it grants nothing: guarded lists re-check the API key on every page. Completion candidates are equally in-process: existing task ids, one declared focus vocabulary, and existing resource URI segments, nothing fetched from outside.
- **Prompt arguments are inserted verbatim.** Template rendering embeds the caller's `focus`/`reviewer` strings and the task title exactly as supplied; the caller owns that content, as with any prompt template system.

## License

MIT
