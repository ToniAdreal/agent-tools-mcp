# agent-tools-mcp

A zero-runtime-dependency [MCP](https://modelcontextprotocol.io/) (Model Context Protocol) server in TypeScript. It speaks JSON-RPC 2.0 over newline-delimited stdio and exposes a small, real tool surface for AI agents: a task lifecycle (create → advance → settle) plus escrow fee quotes, guarded by per-call API-key auth.

Built to be read as much as run: the protocol layer, the auth check, and the state machine are each a single file with behavior pinned by tests (21 tests, all passing).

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
| `settlement.status` | `taskId` | settlement state derived from the task state |

Lifecycle: `DRAFT → OPEN → IN_PROGRESS → IN_REVIEW → APPROVED → PAID`, with `cancel` allowed from any non-terminal state. `settlement.status` maps `PAID → settled`, `APPROVED → payable`, `CANCELLED → cancelled`, everything else → `not_payable`.

Successful `tools/call` results follow MCP convention: a `content` text block plus `structuredContent` carrying the same payload.

## Auth and errors

`initialize`, `ping`, and `tools/list` are open for discovery. Every `tools/call` must carry `params.apiKey` matching the server's key (set via `--api-key` or `AGENT_TOOLS_API_KEY`), compared in constant time (SHA-256 digests + `timingSafeEqual`). A missing or wrong key returns a JSON-RPC error and the tool is **not executed**. A server started without a key rejects every `tools/call`.

Every error carries a named code in `error.data.code`:

| Code | JSON-RPC | When |
| --- | --- | --- |
| `PARSE_ERROR` | -32700 | line is not valid JSON |
| `INVALID_REQUEST` | -32600 | not a JSON-RPC 2.0 request object (batch arrays included) |
| `METHOD_NOT_FOUND` | -32601 | unknown method |
| `INVALID_PARAMS` | -32602 | argument shape errors (missing/wrong-typed/unknown fields) |
| `UNAUTHORIZED` | -32001 | missing or incorrect API key |
| `UNKNOWN_TOOL` | -32002 | `tools/call` for a tool that does not exist |

Domain failures (illegal transition, unknown task id, invalid amounts) are returned as MCP tool errors: a normal result with `isError: true` and the named code (`INVALID_TRANSITION`, `NOT_FOUND`, `VALIDATION`) in `structuredContent`. Malformed input never crashes the process; messages without an `id` are treated as notifications and never answered.

## Design notes

- **Integer cents everywhere.** No floats touch money; the escrow fee uses integer ceiling math, `ceil(amountCents * feeBps / 10000)`, so a quote never under-collects.
- **Defensive copies.** Tool results are copies; mutating a returned task cannot corrupt the store.
- **Self-contained engine.** The task/escrow semantics mirror the author's [dataquest-task-lifecycle](https://github.com/ToniAdreal/dataquest-task-lifecycle) and [escrow-state-machine-ts](https://github.com/ToniAdreal/escrow-state-machine-ts), reimplemented here without cross-repo imports so this server stays a single installable unit.

## Honest boundaries

- **In-memory only.** State lives in the server process; restarting loses every task. No persistence, no multi-connection sharing — one stdio client per process.
- **Per-call API key is a demo-grade guard.** Standard MCP clients do not send a per-call `apiKey`, so out of the box this server is best driven by custom agent harnesses or the Inspector's manual calls. It demonstrates the auth *shape* (constant-time check, fail-closed, no execution on rejection), not a production auth story.
- **Protocol subset.** Only `initialize`, `ping`, `tools/list`, and `tools/call` are implemented — no resources, prompts, sampling, or streamable HTTP transport. Protocol version is pinned to `2024-11-05`.

## License

MIT
