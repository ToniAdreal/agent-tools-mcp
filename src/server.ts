/**
 * MCP (Model Context Protocol) server speaking JSON-RPC 2.0 over
 * newline-delimited stdio, zero runtime dependencies.
 *
 * Supported methods: `initialize`, `ping`, `tools/list`, `tools/call`,
 * `resources/list`, `resources/templates/list`, `resources/read`,
 * `resources/subscribe`, `resources/unsubscribe`, `prompts/list`,
 * `prompts/get`, `completion/complete`, `logging/setLevel`, and the
 * long-running-task surface `tasks/get`, `tasks/result`,
 * `tasks/cancel`, `tasks/list` — the
 * three MCP primitives
 * (tools, resources, prompts) plus argument completion and resource
 * subscriptions. Messages without an `id` are notifications and are
 * never answered.
 *
 * Subscriptions and list-changed announcements (see
 * `notifications.ts`): a subscribed resource that changes triggers
 * `notifications/resources/updated` (URI only; the client re-reads
 * through the guarded path), and registry membership changes — a
 * created task, an embedder-registered or unregistered tool/prompt —
 * trigger the matching `notifications/<surface>/list_changed`.
 * Delivery needs the `clientNotification` sink; without one the
 * server advertises `subscribe: false, listChanged: false` and
 * rejects subscribe calls, so the advertised capabilities always
 * match what the process can do. A throwing sink is counted, never
 * propagated: the triggering change stands.
 *
 * All four list methods share cursor pagination (see `pagination.ts`):
 * an opaque cursor encodes the next offset plus a fingerprint of the
 * full list, `params.pageSize` is clamped to the server's configured
 * maximum, the last page omits `nextCursor`, and a tampered, stale, or
 * cross-list cursor fails closed with `INVALID_CURSOR` (-32602).
 * Client capabilities declared in `initialize` gate the three
 * server-initiated requests (see `client.ts`): `elicitation/create`
 * asks the user for structured input (used by `handleLineAsync` to
 * fill missing `task.create` fields; decline/cancel never executes
 * the tool, accepted content is re-validated against the requested
 * schema), `roots/list` scopes the `workspace.readText` file tool to
 * declared workspace roots, and `sampling/createMessage` asks the
 * client's model for a text completion (bounded request subset,
 * result re-validated before it reaches the caller). Undeclared
 * capabilities fail closed. All round-trips are audited without
 * recording user input, root paths, prompts, or completions (hashes
 * only).
 *
 * Progress and cancellation (see `progress.ts`): a client that
 * sends `params._meta.progressToken` on `tools/call` receives
 * `notifications/progress` for that token — built-in tools report
 * executing/completed stages, embedder handlers report their own
 * through the call context, and values increase monotonically per
 * token or are suppressed. A `notifications/cancelled` for an
 * in-flight request (in practice one waiting on the elicitation
 * round-trip) stops it before execution and suppresses its
 * response, as the MCP specification requires; cancelling an
 * unknown or completed id is ignored and counted.
 *
 * Logging (see `logging.ts`): when a notification sink is wired the
 * server advertises the `logging` capability and the client sets
 * the severity threshold with `logging/setLevel` (the eight
 * RFC 5424 levels; anything else fails closed with
 * `INVALID_PARAMS` and the threshold stands). Records at or above
 * the threshold go out as `notifications/message`
 * (`{ level, logger, data }`); records below it are filtered and
 * counted, never sent. Built-in tools log the elicitation wait at
 * `info` and execution failures at `error` (tool name and error
 * code only — never arguments or user input), and embedder
 * handlers log through the call context. The threshold is
 * per-session state: it starts at `info` and a fresh `initialize`
 * resets it. Without a sink the capability is not advertised and
 * `logging/setLevel` fails closed with `LOGGING_UNAVAILABLE`.
 *
 * Long-running tasks (see `tasks.ts`): a `tools/call` carrying
 * `params.task` runs in the background — embedder handlers may be
 * `async` — and immediately returns a task handle
 * (`working`/`completed`/`failed`/`cancelled`) instead of the tool
 * result. The client polls `tasks/get`, replays the stored outcome
 * (tool result or JSON-RPC error, exactly as the synchronous call
 * would have returned) with `tasks/result`, abandons work with
 * `tasks/cancel` (the handler's abort signal fires, the same
 * cooperative signal `notifications/cancelled` drives), and pages
 * handles with `tasks/list`. `tasks/result` never blocks: a working
 * task fails closed with `TASK_NOT_READY`. Each tool declares
 * `execution.taskSupport` (`optional` for the built-ins, `forbidden`
 * by default for embedder tools, `required` tools refuse synchronous
 * calls). The `ttl` retention window (client-requested, server-clamped)
 * bounds both the working period and result retention; expiry is lazy
 * and fail-closed (`TASK_EXPIRED`, distinct from `TASK_NOT_FOUND` via
 * bounded tombstones), terminal transitions push
 * `notifications/tasks/status` when a sink is wired, and progress
 * tokens / log records from the handler keep flowing for the task's
 * whole life, not just the creating request. The original call is
 * audited once, when the task settles, is cancelled, or expires;
 * every `tasks/*` call is guarded and audited under `MCP_TASK`.
 * Tasks are in-process state and die with the process.
 *
 * Tool annotations (see `tool-policy.ts`): every built-in tool
 * declares MCP `annotations` in `tools/list` (`readOnlyHint`,
 * `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`)
 * so a client can gate calls by declared risk — auto-approving
 * read-only tools and forcing a human approval for destructive
 * ones. Embedder tools may declare annotations at registration;
 * known hint fields are type-checked fail-closed there, unknown
 * fields pass through verbatim for forward compatibility, and the
 * stored copy cannot be mutated by the caller afterwards. The
 * exported client policy gate treats a tool that declares nothing
 * as least-trusted (the specification defaults), never as safe.
 *
 * Tool output schemas (see `output-schema.ts`): every built-in tool
 * declares an `outputSchema` in `tools/list`, embedder tools may
 * declare one at registration, and a successful payload is validated
 * against it before it reaches the wire (synchronous and
 * task-augmented calls alike). A payload that drifts from the
 * declared shape fails closed as an `OUTPUT_SCHEMA_VIOLATION` tool
 * error naming the violating paths and rules — never the values —
 * and the invalid payload is not sent. Schemas are validated at
 * registration (unsupported JSON Schema keywords are refused rather
 * than silently unenforced) and stored as deep copies. Tools without
 * an `outputSchema` keep the previous unchecked behaviour, and error
 * results (`isError: true`) are exempt: the schema describes success.
 *
 * Idempotency keys (see `idempotency.ts`): a `tools/call` carrying
 * `params._meta.idempotencyKey` records its first successful result
 * under the key, scoped to the authenticated caller and the tool.
 * A retry with the same key and arguments replays the recorded
 * result (marked in `_meta`) instead of re-executing side effects;
 * the same key with different arguments, a retry while the first
 * attempt is still running, and a store full of in-flight keys are
 * each refused by name. Failures release the key. Records expire
 * after a TTL and the store is capacity-bounded with counted
 * eviction. The store is process memory, not a distributed
 * exactly-once guarantee.
 *
 * Bounded inbound queue (see `backpressure.ts`): executing tool
 * calls hold a slot under global, per-tool, and per-principal
 * in-flight caps, so one caller cannot occupy every slot. A
 * synchronous call that finds no slot fails fast with
 * `SERVER_OVERLOADED` (-32016) and a `retryAfterMs` hint; a
 * task-augmented call may wait in a bounded queue (handle issued
 * immediately, handler starts on promotion), and a wait that
 * exceeds `queueWaitTimeoutMs` settles the task as
 * `QUEUE_WAIT_TIMEOUT` (-32017) without the handler ever running.
 * Cancelling or expiring a queued task releases its waiting
 * position at once. Admission order is pinned: auth, declaration
 * verdicts, idempotency, rate limit, then queue admission, then
 * task-registry creation — a replay or a rate-limited call spends
 * no slot, and an overloaded keyed call releases its idempotency
 * reservation so the retry may execute. The queue is process
 * memory, not distributed limiting. Pass `backpressure: false` to
 * disable.
 *
 * `completion/complete` prefix-completes prompt arguments and resource
 * template variables from declared candidate sets and existing
 * resource URI segments, capped with a `hasMore` flag.
 *
 * OAuth bearer authorization (see `oauth.ts`): with `options.oauth`
 * configured the server is an OAuth resource server for remote
 * deployments — it publishes RFC 9728 protected-resource metadata
 * (`protectedResourceMetadata()`), answers header checks for an HTTP
 * layer (`authorizeHttpRequest()`, 401 with a `WWW-Authenticate`
 * challenge when no token is presented), and enforces per-tool
 * `requiredScopes` fail-closed before any tool runs. The HTTP layer
 * forwards the request's `Authorization` header as the auth context
 * (`handleLine(line, { authorization })`); a presented bearer token
 * must validate (audience, expiry, issuer, scopes) and never falls
 * back to the API key. Without a header the per-call API key path is
 * unchanged. Audit records carry the principal and scope verdict,
 * never the token. The server issues no tokens: validation is the
 * embedder's injected callback.
 *
 * Discovery lists that carry no engine data (`tools/list`,
 * `resources/templates/list`, `prompts/list`) are open. Everything
 * that returns engine data (`tools/call`, `resources/list`,
 * `resources/read`, `resources/subscribe`, `resources/unsubscribe`,
 * `prompts/get`, `completion/complete`, `tasks/get`, `tasks/result`,
 * `tasks/cancel`, `tasks/list`) requires a per-call API key
 * (`params.apiKey`) checked in constant time against the key the
 * server was constructed with; a missing or wrong key returns a
 * JSON-RPC error and nothing executes or is read.
 *
 * Every guarded attempt is audited (see `audit.ts`): timestamp, key
 * fingerprint (never the plaintext key), action class (`TOOL_CALL`,
 * `RESOURCE_READ`, `PROMPT_GET`), target label, argument hash,
 * classified outcome, and duration, kept in a bounded in-process ring
 * and exportable as NDJSON. Authenticated calls pass a per-key
 * token-bucket rate limiter before execution; an over-limit call is
 * rejected with `RATE_LIMITED` and never runs.
 *
 * Metrics (see `metrics.ts`): every audit record also feeds an
 * in-process metrics registry — per-tool call counters by outcome
 * and kind (executed / replayed / cancelled) and a latency
 * histogram that excludes idempotency replays — exportable as
 * Prometheus text via `exportMetricsPrometheus()` for the embedder
 * to serve from its own `/metrics` route. Label cardinality is
 * bounded: only tool/action/outcome/kind by default, a hard series
 * cap, and overflow folding into `__overflow__` instead of silent
 * drops. Pass `metrics: false` to disable aggregation.
 *
 * Error taxonomy: every failure is classified into one of five categories
 * (`AUTH_FAILED`, `UNKNOWN_TOOL`, `INVALID_ARGUMENTS`,
 * `TOOL_EXECUTION_FAILED`, `RATE_LIMITED`; see `TOOL_ERROR_TAXONOMY` in
 * `audit.ts` for the wire mapping) and carries a named `data.code`:
 * - JSON-RPC errors: PARSE_ERROR (-32700), INVALID_REQUEST (-32600),
 *   METHOD_NOT_FOUND (-32601), INVALID_PARAMS (-32602),
 *   UNAUTHORIZED (-32001), UNKNOWN_TOOL (-32002), RATE_LIMITED (-32003),
 *   INSUFFICIENT_SCOPE (-32012).
 * - Tool execution errors (domain failures such as INVALID_TRANSITION or
 *   NOT_FOUND) follow MCP convention: a normal result with `isError: true`
 *   and the named code plus `category: "TOOL_EXECUTION_FAILED"` inside
 *   `structuredContent`.
 *
 * `handleLine` never throws: malformed input yields an error response,
 * not a crashed process.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import {
  ClientCapabilityError,
  NO_CLIENT_CAPABILITIES,
  elicitationSchemaHash,
  parseClientCapabilities,
  parseRootsResult,
  resolveWithinRoots,
  samplingRequestHash,
  validateSamplingRequest,
  validateSamplingResult,
  validateElicitationResult,
  validateElicitationSchema,
  type ClientCapabilities,
  type ElicitationResult,
  type ElicitationSchema,
  type SamplingRequest,
  type SamplingResult,
  type WorkspaceRoot,
} from "./client.js";
import { AgentToolsEngine, EngineError, TASK_EVENTS } from "./engine.js";
import {
  AuditLog,
  TokenBucketRateLimiter,
  fingerprintApiKey,
  hashArguments,
  type AuditAction,
  type RateLimitOptions,
  type ToolCallAuditRecord,
  type ToolCallOutcome,
  type ToolErrorCategory,
} from "./audit.js";
import {
  PROMPTS,
  RESOURCE_MIME_TYPE,
  RESOURCE_TEMPLATES,
  PromptArgumentError,
  ResourceUriError,
  listResources,
  parseResourceUri,
  promptArgumentCandidates,
  renderPrompt,
  resourceTemplateCandidates,
  validatePromptArguments,
  type PromptDefinition,
} from "./surface.js";
import { DEFAULT_MAX_PAGE_SIZE, InvalidCursorError, paginate } from "./pagination.js";
import {
  RequestTracker,
  parseCancelledParams,
  parseProgressToken,
  type CancellationStats,
  type ProgressToken,
  type ProgressUpdate,
} from "./progress.js";
import {
  NotificationHub,
  type ListChangedSurface,
  type NotificationSink,
  type NotificationStats,
} from "./notifications.js";
import { parseSetLevelParams, type LogLevel } from "./logging.js";
import type { StoredServerEvent } from "./event-store.js";
import {
  OutputSchemaViolationError,
  validateOutputSchema,
  validateStructuredContent,
  type OutputSchema,
} from "./output-schema.js";
import {
  OAuthConfigError,
  OAuthResourceServer,
  validateScopes,
  type OAuthDecision,
  type OAuthResourceServerOptions,
  type ProtectedResourceMetadata,
} from "./oauth.js";
import {
  validateToolAnnotations,
  type ToolAnnotations,
} from "./tool-policy.js";
import {
  childTraceContext,
  extractTraceContext,
  traceMeta,
  type ChildTraceContext,
} from "./trace-context.js";
import {
  IDEMPOTENCY_IN_FLIGHT,
  IDEMPOTENCY_KEY_REUSE,
  IDEMPOTENCY_STORE_FULL,
  INVALID_IDEMPOTENCY_KEY,
  IdempotencyStore,
  fingerprintIdempotencyKey,
  hasIdempotencyKey,
  parseIdempotencyKey,
  type IdempotencyStats,
} from "./idempotency.js";
import {
  BackpressureError,
  BoundedInboundQueue,
  QUEUE_WAIT_TIMEOUT,
  SERVER_OVERLOADED,
  type BackpressureLease,
  type BackpressureOptions,
  type BackpressureStats,
} from "./backpressure.js";
import {
  MetricsRegistry,
  type MetricsOptions,
  type MetricsSnapshot,
} from "./metrics.js";
import {
  TaskRegistry,
  TaskRegistryFullError,
  parseTaskAugmentation,
  parseTaskIdParams,
  type McpTask,
  type TaskOutcome,
  type TaskStats,
  type TaskSupport,
} from "./tasks.js";

export const PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "agent-tools-mcp", version: "0.8.0" } as const;

/** Default ceiling for one `workspace.readText` read (64 KiB). */
export const WORKSPACE_READ_MAX_BYTES = 65536;

/** Hard cap on values one `completion/complete` response may carry. */
export const COMPLETION_MAX_VALUES = 100;

/** JSON-RPC code for a well-formed resource URI whose record does not exist. */
export const RESOURCE_NOT_FOUND_CODE = -32004;

/** JSON-RPC code when subscribe is called but no notification sink is wired. */
export const SUBSCRIPTIONS_UNAVAILABLE_CODE = -32005;

/** JSON-RPC code when logging/setLevel is called but no notification sink is wired. */
export const LOGGING_UNAVAILABLE_CODE = -32006;

/** JSON-RPC code for a taskId this server never issued (or whose tombstone aged out). */
export const TASK_NOT_FOUND_CODE = -32007;

/** JSON-RPC code when tasks/result is called on a still-working task (never blocks). */
export const TASK_NOT_READY_CODE = -32008;

/** JSON-RPC code when a task's ttl retention window has expired. */
export const TASK_EXPIRED_CODE = -32009;

/** JSON-RPC code when tasks/result is called on a cancelled task. */
export const TASK_CANCELLED_CODE = -32010;

/** JSON-RPC code when the bounded task registry holds only unexpired tasks. */
export const TASK_REGISTRY_FULL_CODE = -32011;

/** JSON-RPC code when an idempotency key is reused with different arguments. */
export const IDEMPOTENCY_KEY_REUSE_CODE = -32013;

/** JSON-RPC code when a retry arrives while the first attempt still runs. */
export const IDEMPOTENCY_IN_FLIGHT_CODE = -32014;

/** JSON-RPC code when the idempotency store holds only in-flight keys. */
export const IDEMPOTENCY_STORE_FULL_CODE = -32015;

/** JSON-RPC code when a genuine bearer token lacks a tool's required scope (HTTP 403). */
export const INSUFFICIENT_SCOPE_CODE = -32012;

/** JSON-RPC code when every execution slot and queue position is taken. */
export const SERVER_OVERLOADED_CODE = -32016;

/** JSON-RPC code when a queued task-augmented call waited too long for a slot. */
export const QUEUE_WAIT_TIMEOUT_CODE = -32017;

/**
 * Transport auth context for one request: the HTTP `Authorization`
 * header value, forwarded by the embedder's HTTP layer. Kept out of
 * the JSON-RPC params so the token never travels inside the message
 * body or the argument hash.
 */
export interface RequestAuthContext {
  authorization?: string;
}

type JsonRpcId = string | number | null;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * JSON Schema (object-typed) describing the `structuredContent` a
   * successful call returns, advertised in `tools/list` and enforced
   * server-side before the result reaches the wire: a non-conforming
   * payload fails closed as `OUTPUT_SCHEMA_VIOLATION` and is not
   * sent. Validated at registration; unsupported keywords are
   * refused. Omit for the previous unchecked behaviour.
   */
  outputSchema?: OutputSchema;
  /**
   * Long-running-task support declaration (MCP `execution.taskSupport`):
   * `optional` tools may run synchronously or as a task, `required`
   * tools refuse synchronous calls, `forbidden` tools refuse
   * task-augmented calls. Built-ins declare `optional`; embedder
   * tools default to `forbidden` when undeclared, as the
   * specification prescribes.
   */
  execution?: { taskSupport: TaskSupport };
  /**
   * OAuth scopes a bearer token must carry to call this tool
   * (enforced only on the bearer path; the API key is full access).
   * Advertised in `tools/list`, validated at registration, and —
   * when OAuth is configured — every scope must be in
   * `scopesSupported` or registration/construction fails closed.
   * Omit for a tool any genuine token may call.
   */
  requiredScopes?: string[];
  /**
   * MCP tool annotations (`readOnlyHint`, `destructiveHint`,
   * `idempotentHint`, `openWorldHint`, `title`) advertised in
   * `tools/list` so clients can gate calls by declared risk.
   * Validated at registration (known hints must be booleans,
   * unknown fields pass through verbatim) and stored as a copy.
   * Omit and the client policy gate treats the tool as
   * least-trusted, per the specification defaults.
   */
  annotations?: ToolAnnotations;
}

/**
 * Context handed to an embedder tool handler for one call: report
 * progress against the client's token (a no-op returning false
 * when the client sent none) and poll whether the client has
 * cancelled this request between steps.
 */
export interface ToolCallContext {
  /** JSON-RPC id of the `tools/call` request. */
  requestId: JsonRpcId;
  /** The client's progress token, when it sent one. */
  progressToken?: ProgressToken;
  /**
   * The child span minted for this call when the client sent a
   * valid W3C trace context (`params._meta.traceparent`): same
   * trace id, this server's span id, sampled flag inherited.
   * Progress and log notifications from this call already carry
   * its `traceparent`; a handler making downstream calls should
   * propagate `traceparent` (and `tracestate`) onward. Absent on
   * untraced calls and when the sent context was malformed (named
   * `INVALID_TRACE_CONTEXT` in the audit record instead).
   */
  traceContext?: ChildTraceContext;
  /**
   * The client's idempotency key for this call
   * (`params._meta.idempotencyKey`), when it sent one. The handler
   * only ever runs for the first attempt under a key — retries
   * replay the recorded result — so a handler making downstream
   * calls may forward the key to extend the same deduplication.
   */
  idempotencyKey?: string;
  /**
   * Send `notifications/progress` for this call. Returns false
   * when there is no token, no notification sink, or the update
   * does not increase past the last value for the token. Throws
   * `ProgressValidationError` for a malformed update.
   */
  reportProgress: (update: ProgressUpdate) => boolean;
  /**
   * Emit a log record (`notifications/message`) from this call.
   * The logger defaults to the tool's name; pass `logger` to name
   * a sub-component instead. Returns false when the record falls
   * below the client's `logging/setLevel` threshold (filtered and
   * counted) or no notification sink is wired. Throws
   * `LogValidationError` for a malformed record (unknown level,
   * empty logger, non-JSON or over-cap data).
   */
  log: (level: LogLevel, data: unknown, logger?: string) => boolean;
  /** True once the client has cancelled this request. */
  isCancelled: () => boolean;
  /**
   * Abort signal for this call: fires when the client cancels the
   * request (`notifications/cancelled`) or, for a task-augmented
   * call, when the task is cancelled (`tasks/cancel`) or expires.
   * Cooperative: a handler that ignores it and finishes anyway has
   * its result discarded once the task is terminal.
   */
  signal: AbortSignal;
}

/**
 * Handler for an embedder-registered tool. Receives the raw arguments
 * object (the handler owns its validation) plus the call context,
 * and returns the payload carried in `structuredContent`. Throw an
 * `Error` with a string `code` property to surface a named tool error.
 * An `async` handler (or one returning a promise) only runs under
 * task-augmented execution (`params.task` on `tools/call`, with
 * `execution.taskSupport` declared `optional` or `required`); a
 * synchronous call to it fails closed with `ASYNC_TOOL_REQUIRES_TASK`
 * before the handler body runs.
 */
export type CustomToolHandler = (
  args: Record<string, unknown>,
  context: ToolCallContext,
) => unknown | Promise<unknown>;

/**
 * Renderer for an embedder-registered prompt. Receives the validated
 * string arguments and returns the prompt text.
 */
export type CustomPromptRenderer = (args: Record<string, string>) => string;

const TASK_STATES = ["DRAFT", "OPEN", "IN_PROGRESS", "IN_REVIEW", "APPROVED", "PAID", "CANCELLED"];

/** Declared shape of every task payload the built-in tools return. */
const TASK_OUTPUT_SCHEMA: OutputSchema = {
  type: "object",
  properties: {
    id: { type: "string", pattern: "^task-[0-9]+$" },
    title: { type: "string", minLength: 1 },
    state: { type: "string", enum: TASK_STATES },
    amountCents: { type: "integer", minimum: 0 },
    currency: { type: "string", pattern: "^[A-Z]{3}$" },
    history: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          seq: { type: "integer", minimum: 1 },
          event: { type: "string", enum: ["create", ...TASK_EVENTS] },
          from: { type: ["string", "null"], enum: [...TASK_STATES, null] },
          to: { type: "string", enum: TASK_STATES },
        },
        required: ["seq", "event", "from", "to"],
        additionalProperties: false,
      },
    },
  },
  required: ["id", "title", "state", "amountCents", "currency", "history"],
  additionalProperties: false,
};

export const TOOLS: ToolDefinition[] = [
  {
    name: "task.create",
    annotations: {
      title: "Create task",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    requiredScopes: ["task:write"],
    description: "Create a task in DRAFT state with an integer-cent amount.",
    execution: { taskSupport: "optional" },
    outputSchema: TASK_OUTPUT_SCHEMA,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        amountCents: { type: "integer", minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["title", "amountCents"],
      additionalProperties: false,
    },
  },
  {
    name: "task.advance",
    annotations: {
      title: "Advance task",
      readOnlyHint: false,
      // pay/cancel are irreversible lifecycle transitions.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    requiredScopes: ["task:write"],
    description:
      "Advance a task with a lifecycle event: publish, start, submit, approve, pay, or cancel.",
    execution: { taskSupport: "optional" },
    outputSchema: TASK_OUTPUT_SCHEMA,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        event: { type: "string", enum: [...TASK_EVENTS] },
      },
      required: ["id", "event"],
      additionalProperties: false,
    },
  },
  {
    name: "task.get",
    annotations: {
      title: "Get task",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    requiredScopes: ["task:read"],
    description: "Fetch a task by id, including its lifecycle history.",
    execution: { taskSupport: "optional" },
    outputSchema: TASK_OUTPUT_SCHEMA,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "escrow.quote",
    annotations: {
      title: "Quote escrow fee",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    requiredScopes: ["escrow:quote"],
    description:
      "Quote an escrow deposit: fee in basis points (default 250) rounded up to the next cent, charged on top of the amount.",
    execution: { taskSupport: "optional" },
    outputSchema: {
      type: "object",
      properties: {
        amountCents: { type: "integer", minimum: 0 },
        feeBps: { type: "integer", minimum: 0, maximum: 10000 },
        feeCents: { type: "integer", minimum: 0 },
        totalCents: { type: "integer", minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["amountCents", "feeBps", "feeCents", "totalCents", "currency"],
      additionalProperties: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        amountCents: { type: "integer", minimum: 0 },
        feeBps: { type: "integer", minimum: 0, maximum: 10000 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["amountCents"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace.readText",
    annotations: {
      title: "Read workspace file",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      // Scoped to client-declared roots only, never the open world.
      openWorldHint: false,
    },
    requiredScopes: ["workspace:read"],
    description:
      "Read a UTF-8 text file inside a client-declared workspace root (roots/list). Paths resolving outside every root, including via symlinks, are refused. Requires the client to have declared the roots capability and the server to have fetched roots.",
    execution: { taskSupport: "optional" },
    outputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1 },
        bytes: { type: "integer", minimum: 0, maximum: WORKSPACE_READ_MAX_BYTES },
        text: { type: "string" },
      },
      required: ["path", "bytes", "text"],
      additionalProperties: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        maxBytes: { type: "integer", minimum: 1, maximum: WORKSPACE_READ_MAX_BYTES },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "settlement.status",
    annotations: {
      title: "Settlement status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    requiredScopes: ["task:read"],
    description: "Report the settlement state derived from a task's lifecycle state.",
    execution: { taskSupport: "optional" },
    outputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", pattern: "^task-[0-9]+$" },
        taskState: { type: "string", enum: TASK_STATES },
        settlement: { type: "string", enum: ["not_payable", "payable", "settled", "cancelled"] },
        amountCents: { type: "integer", minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["taskId", "taskState", "settlement", "amountCents", "currency"],
      additionalProperties: false,
    },
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
];

/** Constant-time API-key comparison (hash first so lengths never leak). */
export function verifyApiKey(expected: string | undefined, provided: unknown): boolean {
  if (typeof expected !== "string" || expected === "") return false;
  if (typeof provided !== "string" || provided === "") return false;
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(a, b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function result(id: JsonRpcId, value: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: value });
}

function rpcError(
  id: JsonRpcId,
  code: number,
  name: string,
  message: string,
  extra: {
    category?: ToolErrorCategory;
    retryAfterMs?: number;
    httpStatus?: number;
    wwwAuthenticate?: string;
    requiredScopes?: string[];
    missingScopes?: string[];
    /** Saturated backpressure cap, on SERVER_OVERLOADED only. */
    limit?: string;
  } = {},
): string {
  const data: Record<string, unknown> = { code: name };
  if (extra.category !== undefined) data.category = extra.category;
  if (extra.retryAfterMs !== undefined) data.retryAfterMs = extra.retryAfterMs;
  if (extra.httpStatus !== undefined) data.httpStatus = extra.httpStatus;
  if (extra.wwwAuthenticate !== undefined) data.wwwAuthenticate = extra.wwwAuthenticate;
  if (extra.requiredScopes !== undefined) data.requiredScopes = extra.requiredScopes;
  if (extra.missingScopes !== undefined) data.missingScopes = extra.missingScopes;
  if (extra.limit !== undefined) data.limit = extra.limit;
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } });
}

function toolSuccess(payload: unknown, meta?: Record<string, unknown>): unknown {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

function toolError(
  code: string,
  message: string,
  extra: { violations?: unknown; truncated?: boolean } = {},
  meta?: Record<string, unknown>,
): unknown {
  return {
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: {
      error: {
        code,
        message,
        category: "TOOL_EXECUTION_FAILED",
        ...(extra.violations !== undefined ? { violations: extra.violations } : {}),
        ...(extra.truncated !== undefined ? { truncated: extra.truncated } : {}),
      },
    },
    isError: true,
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

class ParamError extends Error {}

function reqString(args: Record<string, unknown>, field: string): string {
  const v = args[field];
  if (typeof v !== "string" || v === "") throw new ParamError(`${field} must be a non-empty string`);
  return v;
}

function reqInt(args: Record<string, unknown>, field: string): number {
  const v = args[field];
  if (typeof v !== "number" || !Number.isInteger(v)) throw new ParamError(`${field} must be an integer`);
  return v;
}

function optInt(args: Record<string, unknown>, field: string): number | undefined {
  return args[field] === undefined ? undefined : reqInt(args, field);
}

function optString(args: Record<string, unknown>, field: string): string | undefined {
  return args[field] === undefined ? undefined : reqString(args, field);
}

function checkKeys(args: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new ParamError(`unknown argument: ${key}`);
  }
}

export interface McpServerOptions {
  apiKey?: string;
  /**
   * OAuth resource-server configuration for remote deployments.
   * When set, bearer tokens forwarded via the request auth context
   * are validated and per-tool `requiredScopes` are enforced;
   * malformed configuration (including a built-in tool scope
   * missing from `scopesSupported`) throws at construction.
   */
  oauth?: OAuthResourceServerOptions;
  engine?: AgentToolsEngine;
  /** Pre-built audit log; takes precedence over `auditCapacity`. */
  auditLog?: AuditLog;
  /** Audit ring capacity when no `auditLog` is supplied. Default 1000. */
  auditCapacity?: number;
  /**
   * Per-key token-bucket limits. Defaults: capacity 60, refill 10/second.
   * Pass `false` to disable rate limiting (auditing stays on).
   */
  rateLimit?: RateLimitOptions | false;
  /**
   * Maximum items one list page may return; a client's `pageSize`
   * above this is clamped to it, and it is also the default page
   * size. Default 50.
   */
  maxPageSize?: number;
  /**
   * Maximum values one `completion/complete` response carries before
   * `hasMore` is set. Default (and hard ceiling) 100.
   */
  maxCompletionValues?: number;
  /** Millisecond clock for audit timestamps, durations, and refill. */
  now?: () => number;
  /**
   * Transport for server-initiated client requests
   * (`elicitation/create`, `roots/list`, `sampling/createMessage`): sends one JSON-RPC request
   * to the connected client and resolves with its `result`. The stdio
   * entry point wires this to the same newline channel; in-process
   * embedders inject their own. Without it, elicitation, roots, and sampling
   * fail closed even when the client declared the capabilities.
   */
  clientRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** Timeout for one client request (elicitation/roots/sampling). Default 120000. */
  clientRequestTimeoutMs?: number;
  /**
   * Transport sink for server-initiated notifications
   * (`notifications/resources/updated`, list-changed). The stdio
   * entry point wires this to the same newline channel; in-process
   * embedders inject their own. Without it, subscriptions are
   * unavailable and the advertised capabilities say so.
   */
  clientNotification?: NotificationSink;
  /**
   * Ring capacity of the resumable session event store (retained
   * server notifications a reconnecting client can replay from its
   * `Last-Event-ID`). Default 256, ceiling 10000; malformed values
   * throw at construction.
   */
  eventStoreCapacity?: number;
  /**
   * Retention window for a long-running task when the client
   * requests no `ttl` (milliseconds from creation, covering the
   * working period and result retention; clamped to one hour).
   * Default 300000.
   */
  taskTtlMs?: number;
  /** Suggested `tasks/get` poll interval reported on task objects. Default 1000. */
  taskPollIntervalMs?: number;
  /** Bound on retained task records. Default 1000. */
  maxTasks?: number;
  /**
   * Retention of a completed idempotency record, from completion
   * (milliseconds; a retry at or past the deadline re-executes).
   * Default 86400000 (24 hours), ceiling 7 days.
   */
  idempotencyTtlMs?: number;
  /**
   * Bound on retained idempotency records (in-flight + completed);
   * admitting a new key past it evicts the oldest completed record.
   * Default 1000.
   */
  maxIdempotencyKeys?: number;
  /**
   * Metrics aggregation over audit records. Default on with the
   * registry defaults (256-series cap, default latency buckets);
   * pass options to tune, or `false` to disable.
   */
  metrics?: MetricsOptions | false;
  /**
   * Bounded inbound queue caps (global / per-tool / per-principal
   * in-flight, waiting-room length and wait timeout). Defaults:
   * 64 / 32 / 32 in flight, 128 waiting, 5000ms wait, 1000ms retry
   * hint. Pass `false` to disable backpressure entirely.
   */
  backpressure?: BackpressureOptions | false;
}

/** Runtime wiring for one working task, finalized exactly once. */
interface TaskRuntime {
  controller: AbortController;
  finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string;
  progressToken?: ProgressToken;
  /** Trace `_meta` stamped on the settled task result, when traced. */
  traceMeta?: Record<string, unknown>;
  finalized: boolean;
}

export class McpServer {
  readonly engine: AgentToolsEngine;
  readonly auditLog: AuditLog;
  readonly rateLimiter: TokenBucketRateLimiter | null;
  /** Metrics registry fed by every audit record; null when disabled. */
  readonly metrics: MetricsRegistry | null;
  /** Bounded inbound queue guarding tool execution; null when disabled. */
  readonly backpressure: BoundedInboundQueue | null;
  private readonly apiKey: string | undefined;
  private readonly oauth: OAuthResourceServer | null;
  private readonly now: () => number;
  private readonly maxPageSize: number;
  private readonly maxCompletionValues: number;
  private readonly clientRequest: McpServerOptions["clientRequest"];
  private readonly clientRequestTimeoutMs: number;
  private capabilities: ClientCapabilities = { ...NO_CLIENT_CAPABILITIES };
  private initialized = false;
  private rootsCache: WorkspaceRoot[] | null = null;
  private readonly notifications: NotificationHub;
  private readonly requestTracker = new RequestTracker();
  private readonly tools: ToolDefinition[] = TOOLS.map((t) => ({
    ...t,
    ...(t.annotations !== undefined ? { annotations: { ...t.annotations } } : {}),
  }));
  private readonly prompts: PromptDefinition[] = PROMPTS.map((p) => ({
    ...p,
    arguments: p.arguments.map((a) => ({ ...a })),
  }));
  private readonly taskRegistry: TaskRegistry;
  private readonly idempotencyStore: IdempotencyStore;
  private readonly taskRuntimes = new Map<string, TaskRuntime>();
  private readonly requestAbortControllers = new Map<string, AbortController>();
  private readonly customTools = new Map<string, CustomToolHandler>();
  private readonly customPrompts = new Map<string, CustomPromptRenderer>();

  constructor(options: McpServerOptions = {}) {
    this.engine = options.engine ?? new AgentToolsEngine();
    this.apiKey = options.apiKey;
    this.now = options.now ?? (() => Date.now());
    const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_PAGE_SIZE;
    if (!Number.isInteger(maxPageSize) || maxPageSize < 1) {
      throw new Error(`maxPageSize must be a positive integer, got ${String(maxPageSize)}`);
    }
    this.maxPageSize = maxPageSize;
    const maxCompletionValues = options.maxCompletionValues ?? COMPLETION_MAX_VALUES;
    if (
      !Number.isInteger(maxCompletionValues) ||
      maxCompletionValues < 1 ||
      maxCompletionValues > COMPLETION_MAX_VALUES
    ) {
      throw new Error(
        `maxCompletionValues must be an integer between 1 and ${COMPLETION_MAX_VALUES}, got ${String(maxCompletionValues)}`,
      );
    }
    this.maxCompletionValues = maxCompletionValues;
    this.clientRequest = options.clientRequest;
    this.taskRegistry = new TaskRegistry({
      now: this.now,
      ...(options.taskTtlMs !== undefined ? { defaultTtlMs: options.taskTtlMs } : {}),
      ...(options.taskPollIntervalMs !== undefined
        ? { pollIntervalMs: options.taskPollIntervalMs }
        : {}),
      ...(options.maxTasks !== undefined ? { maxTasks: options.maxTasks } : {}),
    });
    this.idempotencyStore = new IdempotencyStore({
      now: this.now,
      ...(options.idempotencyTtlMs !== undefined ? { ttlMs: options.idempotencyTtlMs } : {}),
      ...(options.maxIdempotencyKeys !== undefined
        ? { maxKeys: options.maxIdempotencyKeys }
        : {}),
    });
    this.notifications = new NotificationHub(
      options.clientNotification,
      options.eventStoreCapacity !== undefined
        ? { eventStoreCapacity: options.eventStoreCapacity }
        : {},
    );
    const clientRequestTimeoutMs = options.clientRequestTimeoutMs ?? 120000;
    if (!Number.isInteger(clientRequestTimeoutMs) || clientRequestTimeoutMs < 1) {
      throw new Error(
        `clientRequestTimeoutMs must be a positive integer, got ${String(clientRequestTimeoutMs)}`,
      );
    }
    this.clientRequestTimeoutMs = clientRequestTimeoutMs;
    this.auditLog =
      options.auditLog ??
      new AuditLog(options.auditCapacity !== undefined ? { capacity: options.auditCapacity } : {});
    this.rateLimiter =
      options.rateLimit === false
        ? null
        : new TokenBucketRateLimiter({ ...(options.rateLimit ?? {}), now: this.now });
    this.metrics = options.metrics === false ? null : new MetricsRegistry(options.metrics ?? {});
    this.backpressure =
      options.backpressure === false
        ? null
        : new BoundedInboundQueue(options.backpressure ?? {});
    if (this.metrics !== null && this.backpressure !== null) {
      const queue = this.backpressure;
      this.metrics.setBackpressureSource(() => queue.stats());
    }
    this.oauth =
      options.oauth === undefined
        ? null
        : new OAuthResourceServer({
            ...options.oauth,
            ...(options.oauth.now === undefined ? { now: this.now } : {}),
          });
    if (this.oauth !== null) {
      // A tool whose scope the metadata never advertises would be
      // unreachable over OAuth; refuse the configuration instead.
      for (const tool of this.tools) {
        for (const scope of tool.requiredScopes ?? []) {
          if (!this.oauth.scopesSupported.includes(scope)) {
            throw new OAuthConfigError(
              `tool ${tool.name} requires scope ${scope}, which oauth.scopesSupported does not declare`,
            );
          }
        }
      }
    }
  }


  /** Notification delivery counters (sent / failed / suppressed / subscriptions). */
  notificationStats(): NotificationStats {
    return this.notifications.stats();
  }

  /**
   * Replay retained server notifications after a reconnecting
   * client's `Last-Event-ID` (number, or the header string a
   * streamable-HTTP transport would forward). Throws
   * `EventGapError` (`EVENT_GAP`) when the id was evicted from the
   * bounded store or is ahead of it — the client must resync in
   * full rather than trust a partial stream. Replay is read-only:
   * it re-executes no tool and re-sends no completed response.
   */
  replayNotifications(lastEventId: unknown): StoredServerEvent[] {
    return this.notifications.replayAfter(lastEventId);
  }

  /**
   * Idempotency counters (retained by state, replayed, refused by
   * kind, expired, evicted). Reading them enforces lazy TTL expiry.
   */
  idempotencyStats(): IdempotencyStats {
    return this.idempotencyStore.stats();
  }

  /**
   * Backpressure counters (in-flight, queue depth, refusals, wait
   * timeouts, cancelled waiters), or null when disabled.
   */
  backpressureStats(): BackpressureStats | null {
    return this.backpressure === null ? null : this.backpressure.stats();
  }

  /** Cancellation counters (in-flight / cancelled / ignored). */
  cancellationStats(): CancellationStats {
    return this.requestTracker.stats();
  }

  /**
   * Long-running-task counters (retained by status, expired,
   * discarded late results). Reading them enforces lazy ttl expiry.
   */
  taskStats(): TaskStats {
    this.sweepExpiredTasks();
    return this.taskRegistry.stats();
  }

  /**
   * Finalize one working task's runtime exactly once: forget its
   * progress token and append the original `tools/call` audit
   * record with the task's true outcome and duration.
   */
  private finalizeTaskRuntime(
    taskId: string,
    outcome: ToolCallOutcome,
    errorCode?: string,
  ): void {
    const runtime = this.taskRuntimes.get(taskId);
    if (runtime === undefined || runtime.finalized) return;
    runtime.finalized = true;
    this.taskRuntimes.delete(taskId);
    if (runtime.progressToken !== undefined) {
      this.notifications.finishProgress(runtime.progressToken);
    }
    runtime.finish("", outcome, errorCode);
  }

  /**
   * Enforce lazy ttl expiry before any registry access: expired
   * working tasks have their handler signal aborted and their
   * audit record finalized as `TASK_EXPIRED`, so no task is ever
   * observed past its retention window.
   */
  private sweepExpiredTasks(): void {
    for (const expired of this.taskRegistry.sweepExpired()) {
      const runtime = this.taskRuntimes.get(expired.taskId);
      if (runtime !== undefined) runtime.controller.abort();
      if (expired.wasWorking) {
        this.finalizeTaskRuntime(expired.taskId, "TOOL_EXECUTION_FAILED", "TASK_EXPIRED");
      }
    }
  }

  /**
   * Report progress for a client token outside a tool call (for
   * embedders driving their own long-running work). Same rules as
   * the tool-call context: monotonic per token, suppressed and
   * counted when it does not increase or no sink is wired.
   */
  reportProgress(token: ProgressToken, update: ProgressUpdate): boolean {
    return this.notifications.notifyProgress(token, update);
  }

  /**
   * Emit one log record (`notifications/message`) outside a tool
   * call. Delivered only at or above the client's
   * `logging/setLevel` threshold (default `info`); below it the
   * record is filtered and counted. Returns true when the sink
   * accepted it. Throws `LogValidationError` for a malformed
   * record.
   */
  log(level: LogLevel, logger: string, data: unknown): boolean {
    return this.notifications.notifyLog(level, logger, data);
  }

  /** The session's current log severity threshold. */
  logLevel(): LogLevel {
    return this.notifications.logLevel;
  }

  /**
   * RFC 9728 protected-resource metadata for the HTTP layer to serve
   * at the well-known location, or `null` when OAuth is not
   * configured.
   */
  protectedResourceMetadata(): ProtectedResourceMetadata | null {
    return this.oauth?.protectedResourceMetadata() ?? null;
  }

  /**
   * Authorize one HTTP request from its `Authorization` header
   * before dispatch: no token yields the 401 `WWW-Authenticate`
   * challenge (with the metadata URL) an MCP client needs to start
   * discovery, a genuine under-scoped token yields 403
   * `INSUFFICIENT_SCOPE`. Returns `null` when OAuth is not
   * configured.
   */
  authorizeHttpRequest(
    authorizationHeader: string | undefined | null,
    requiredScopes: readonly string[] = [],
  ): OAuthDecision | null {
    return this.oauth?.authorize(authorizationHeader, requiredScopes) ?? null;
  }

  /** Concrete resource URIs the client is subscribed to, sorted. */
  subscribedResources(): string[] {
    return this.notifications.subscriptions();
  }

  /**
   * Announce a registry membership change to the client. The server
   * calls this itself for the changes it makes (task creation, tool
   * and prompt registration); embedders call it when they change a
   * registry through some other path. Suppressed (and counted)
   * before `initialize` or without a notification sink.
   */
  notifyListChanged(surface: ListChangedSurface): boolean {
    return this.notifications.notifyListChanged(surface);
  }

  /**
   * Register an embedder tool alongside the built-ins. The name must
   * be new (built-in names cannot be shadowed), and registration
   * announces `notifications/tools/list_changed`. Calls run through
   * the same audited, rate-limited path as built-in tools.
   */
  registerTool(definition: ToolDefinition, handler: CustomToolHandler): void {
    if (!isRecord(definition) || typeof definition.name !== "string" || definition.name === "") {
      throw new Error("tool definition requires a non-empty name");
    }
    if (typeof definition.description !== "string" || definition.description === "") {
      throw new Error(`tool ${definition.name} requires a non-empty description`);
    }
    if (!isRecord(definition.inputSchema)) {
      throw new Error(`tool ${definition.name} requires an inputSchema object`);
    }
    // Fail closed on a malformed outputSchema at registration, and
    // store the validated deep copy so later caller mutation cannot
    // weaken enforcement.
    const outputSchema =
      definition.outputSchema === undefined
        ? undefined
        : validateOutputSchema(definition.outputSchema, definition.name);
    // Fail closed on malformed annotations at registration, and
    // store the validated copy (unknown fields preserved verbatim)
    // so later caller mutation cannot soften the declared risk.
    const annotations = validateToolAnnotations(definition.annotations, definition.name);
    const requiredScopes =
      definition.requiredScopes === undefined
        ? undefined
        : validateScopes(definition.requiredScopes, `tool ${definition.name} requiredScopes`);
    if (requiredScopes !== undefined && this.oauth !== null) {
      for (const scope of requiredScopes) {
        if (!this.oauth.scopesSupported.includes(scope)) {
          throw new OAuthConfigError(
            `tool ${definition.name} requires scope ${scope}, which oauth.scopesSupported does not declare`,
          );
        }
      }
    }
    if (typeof handler !== "function") {
      throw new Error(`tool ${definition.name} requires a handler function`);
    }
    if (definition.execution !== undefined) {
      if (!isRecord(definition.execution)) {
        throw new Error(`tool ${definition.name} execution must be an object`);
      }
      for (const key of Object.keys(definition.execution)) {
        if (key !== "taskSupport") {
          throw new Error(`tool ${definition.name} has unknown execution field: ${key}`);
        }
      }
      const support = definition.execution.taskSupport;
      if (support !== "forbidden" && support !== "optional" && support !== "required") {
        throw new Error(
          `tool ${definition.name} execution.taskSupport must be forbidden, optional, or required`,
        );
      }
    }
    if (this.tools.some((t) => t.name === definition.name)) {
      throw new Error(`tool already registered: ${definition.name}`);
    }
    this.tools.push({
      ...definition,
      ...(requiredScopes !== undefined ? { requiredScopes } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(definition.execution !== undefined
        ? { execution: { ...definition.execution } }
        : {}),
      ...(annotations !== undefined ? { annotations } : {}),
    });
    this.customTools.set(definition.name, handler);
    this.notifications.notifyListChanged("tools");
  }

  /**
   * Remove an embedder-registered tool and announce the list change.
   * Built-in tools cannot be removed. Returns false when no custom
   * tool has that name.
   */
  unregisterTool(name: string): boolean {
    if (!this.customTools.delete(name)) return false;
    const index = this.tools.findIndex((t) => t.name === name);
    if (index >= 0) this.tools.splice(index, 1);
    this.notifications.notifyListChanged("tools");
    return true;
  }

  /**
   * Register an embedder prompt alongside the built-ins. Arguments
   * are validated fail-closed exactly like built-in prompt
   * arguments before the renderer runs. Registration announces
   * `notifications/prompts/list_changed`.
   */
  registerPrompt(definition: PromptDefinition, renderer: CustomPromptRenderer): void {
    if (!isRecord(definition) || typeof definition.name !== "string" || definition.name === "") {
      throw new Error("prompt definition requires a non-empty name");
    }
    if (typeof definition.description !== "string" || definition.description === "") {
      throw new Error(`prompt ${definition.name} requires a non-empty description`);
    }
    if (!Array.isArray(definition.arguments)) {
      throw new Error(`prompt ${definition.name} requires an arguments array`);
    }
    const seen = new Set<string>();
    for (const argument of definition.arguments) {
      if (
        !isRecord(argument) ||
        typeof argument.name !== "string" ||
        argument.name === "" ||
        typeof argument.description !== "string" ||
        typeof argument.required !== "boolean"
      ) {
        throw new Error(`prompt ${definition.name} has a malformed argument definition`);
      }
      if (seen.has(argument.name)) {
        throw new Error(`prompt ${definition.name} declares argument ${argument.name} twice`);
      }
      seen.add(argument.name);
    }
    if (typeof renderer !== "function") {
      throw new Error(`prompt ${definition.name} requires a renderer function`);
    }
    if (this.prompts.some((p) => p.name === definition.name)) {
      throw new Error(`prompt already registered: ${definition.name}`);
    }
    this.prompts.push({
      ...definition,
      arguments: definition.arguments.map((a) => ({ ...a })),
    });
    this.customPrompts.set(definition.name, renderer);
    this.notifications.notifyListChanged("prompts");
  }

  /**
   * Remove an embedder-registered prompt and announce the list
   * change. Built-in prompts cannot be removed. Returns false when
   * no custom prompt has that name.
   */
  unregisterPrompt(name: string): boolean {
    if (!this.customPrompts.delete(name)) return false;
    const index = this.prompts.findIndex((p) => p.name === name);
    if (index >= 0) this.prompts.splice(index, 1);
    this.notifications.notifyListChanged("prompts");
    return true;
  }

  /** Audit records for every guarded attempt (tools, resources, prompts), oldest first. */
  auditEntries(): ToolCallAuditRecord[] {
    return this.auditLog.entries();
  }

  /** The audit log as NDJSON (one JSON record per line). */
  exportAuditNdjson(): string {
    return this.auditLog.exportNdjson();
  }

  /**
   * Aggregated per-tool metrics (calls, errors, error rate, latency
   * histogram), or null when metrics are disabled.
   */
  metricsSnapshot(): MetricsSnapshot | null {
    return this.metrics === null ? null : this.metrics.snapshot();
  }

  /**
   * Prometheus text exposition of the metrics registry, ready for
   * the embedder to serve from its own `/metrics` route. Empty
   * string when metrics are disabled.
   */
  exportMetricsPrometheus(): string {
    return this.metrics === null ? "" : this.metrics.exportPrometheus();
  }

  /** Handle one newline-delimited JSON-RPC message. Returns null for notifications. */
  handleLine(line: string, authContext?: RequestAuthContext): string | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, "PARSE_ERROR", "input is not valid JSON");
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      return rpcError(null, -32600, "INVALID_REQUEST", "expected a JSON-RPC 2.0 request object");
    }
    const hasId = "id" in parsed && parsed.id !== undefined;
    const id: JsonRpcId =
      typeof parsed.id === "string" || typeof parsed.id === "number" ? parsed.id : null;
    if (!hasId) {
      // Notifications with state: the client's roots changed (the
      // cached scope is stale until the next roots/list), or the
      // client cancelled an in-flight request.
      if (parsed.method === "notifications/roots/list_changed") this.rootsCache = null;
      if (parsed.method === "notifications/cancelled") {
        const cancelled = parseCancelledParams(parsed.params);
        if ("error" in cancelled) {
          // A malformed cancellation cancels nothing; count it as
          // ignored through a sentinel id that is never in flight.
          this.requestTracker.cancel("\u0000malformed-cancelled-notification");
        } else {
          this.requestTracker.cancel(cancelled.requestId, cancelled.reason);
          this.requestAbortControllers
            .get(`${typeof cancelled.requestId}:${String(cancelled.requestId)}`)
            ?.abort();
        }
      }
      return null; // notification: never answered
    }
    const tracked = id !== null && this.requestTracker.begin(id);
    try {
      return this.dispatch(id, parsed.method, parsed.params, authContext);
    } catch (err) {
      // Last-resort guard: a handler bug must surface as an error, not a crash.
      const message = err instanceof Error ? err.message : "internal error";
      return rpcError(id, -32603, "INTERNAL_ERROR", message);
    } finally {
      if (tracked && id !== null) this.requestTracker.end(id);
    }
  }

  private dispatch(id: JsonRpcId, method: string, params: unknown, authContext?: RequestAuthContext): string {
    switch (method) {
      case "initialize": {
        this.capabilities = parseClientCapabilities(params);
        this.rootsCache = null;
        // A fresh initialize is a new session: subscriptions from a
        // previous session are stale and dropped, and the log
        // threshold resets to its default.
        this.notifications.clearSubscriptions();
        this.notifications.resetLogLevel();
        this.notifications.setClientReady(true);
        this.initialized = true;
        const canNotify = this.notifications.transportWired;
        return result(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: canNotify },
            resources: { subscribe: canNotify, listChanged: canNotify },
            prompts: { listChanged: canNotify },
            completions: {},
            // Long-running tasks work by polling even without a
            // notification sink; the sink only adds status pushes.
            tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
            // Logging needs the notification sink; without one the
            // capability is not advertised at all.
            ...(canNotify ? { logging: {} } : {}),
          },
          serverInfo: SERVER_INFO,
        });
      }
      case "ping":
        return result(id, {});
      case "tools/list":
        return this.listTools(id, params, authContext);
      case "tools/call":
        return this.callTool(id, params, authContext);
      case "resources/list":
        return this.listResources(id, params, authContext);
      case "resources/templates/list":
        return this.openList(id, "resources/templates/list", "resourceTemplates", RESOURCE_TEMPLATES, params);
      case "resources/read":
        return this.readResource(id, params, authContext);
      case "resources/subscribe":
        return this.subscribeResource(id, params, true, authContext);
      case "resources/unsubscribe":
        return this.subscribeResource(id, params, false, authContext);
      case "prompts/list":
        return this.openList(id, "prompts/list", "prompts", this.prompts, params);
      case "prompts/get":
        return this.getPrompt(id, params, authContext);
      case "completion/complete":
        return this.complete(id, params, authContext);
      case "logging/setLevel":
        return this.setLogLevel(id, params);
      case "tasks/get":
        return this.getTask(id, params, authContext);
      case "tasks/result":
        return this.taskResult(id, params, authContext);
      case "tasks/cancel":
        return this.cancelTask(id, params, authContext);
      case "tasks/list":
        return this.listTasks(id, params, authContext);
      default:
        return rpcError(id, -32601, "METHOD_NOT_FOUND", `unknown method: ${method}`);
    }
  }

  /**
   * `logging/setLevel`: set the session's log severity threshold.
   * Open like `ping` (it returns no engine data), but fail-closed
   * on every misuse: no notification sink means the capability was
   * never advertised (`LOGGING_UNAVAILABLE`), a call before
   * `initialize` has no session to set, and a malformed level
   * leaves the current threshold standing.
   */
  private setLogLevel(id: JsonRpcId, params: unknown): string {
    if (!this.notifications.transportWired) {
      return rpcError(
        id,
        LOGGING_UNAVAILABLE_CODE,
        "LOGGING_UNAVAILABLE",
        "logging is unavailable: no notification transport is wired",
      );
    }
    if (!this.initialized) {
      return rpcError(
        id,
        -32602,
        "INVALID_PARAMS",
        "logging/setLevel requires initialize first",
        { category: "INVALID_ARGUMENTS" },
      );
    }
    const parsed = parseSetLevelParams(params);
    if ("error" in parsed) {
      return rpcError(id, -32602, "INVALID_PARAMS", parsed.error, {
        category: "INVALID_ARGUMENTS",
      });
    }
    this.notifications.setLogLevel(parsed.level);
    return result(id, {});
  }

  /**
   * Validate the pagination params shared by all four list methods.
   * Returns the cursor/pageSize pair, or an error message. Unknown
   * keys are rejected fail-closed, as everywhere else on this server;
   * `apiKey` is allowed (and ignored) on the open lists so a client
   * can send one params shape everywhere.
   */
  private parsePageParams(
    params: unknown,
  ): { cursor?: string; pageSize?: number } | { error: string } {
    if (params === undefined) return {};
    if (!isRecord(params)) return { error: "list params must be an object" };
    for (const key of Object.keys(params)) {
      if (key !== "cursor" && key !== "pageSize" && key !== "apiKey" && key !== "_meta") {
        return { error: `unknown argument: ${key}` };
      }
    }
    if (params.cursor !== undefined && typeof params.cursor !== "string") {
      return { error: "cursor must be a string" };
    }
    if (
      params.pageSize !== undefined &&
      (typeof params.pageSize !== "number" ||
        !Number.isInteger(params.pageSize) ||
        params.pageSize < 1)
    ) {
      return { error: "pageSize must be a positive integer" };
    }
    return {
      ...(params.cursor !== undefined ? { cursor: params.cursor as string } : {}),
      ...(params.pageSize !== undefined ? { pageSize: params.pageSize as number } : {}),
    };
  }

  /**
   * `tools/list`: open discovery without a bearer token, but a
   * presented token must be genuine and the list is then filtered
   * to the tools its scopes may call — a client should not plan
   * around tools it cannot invoke. Each entry still advertises its
   * `requiredScopes`.
   */
  private listTools(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const authorization = authContext?.authorization;
    if (authorization === undefined) {
      return this.openList(id, "tools/list", "tools", this.tools, params);
    }
    if (this.oauth === null) {
      return rpcError(
        id,
        -32001,
        "OAUTH_NOT_CONFIGURED",
        "bearer token presented but OAuth is not configured on this server",
        { category: "AUTH_FAILED", httpStatus: 401 },
      );
    }
    const decision = this.oauth.authorize(authorization, []);
    if (!decision.authorized) {
      return rpcError(id, -32001, decision.code, decision.message, {
        category: "AUTH_FAILED",
        httpStatus: decision.status,
        wwwAuthenticate: decision.wwwAuthenticate,
        requiredScopes: decision.requiredScopes,
        missingScopes: decision.missingScopes,
      });
    }
    const visible = this.tools.filter((tool) =>
      OAuthResourceServer.hasScopes(decision.scopes, tool.requiredScopes ?? []),
    );
    return this.openList(id, "tools/list", "tools", visible, params);
  }

  /** One page of an open discovery list (`tools`/`resourceTemplates`/`prompts`). */
  private openList<T>(
    id: JsonRpcId,
    method: string,
    field: string,
    items: readonly T[],
    params: unknown,
  ): string {
    const page = this.parsePageParams(params);
    if ("error" in page) {
      return rpcError(id, -32602, "INVALID_PARAMS", page.error, {
        category: "INVALID_ARGUMENTS",
      });
    }
    try {
      const { items: pageItems, nextCursor } = paginate(method, items, {
        ...page,
        maxPageSize: this.maxPageSize,
      });
      return result(id, {
        [field]: pageItems,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        return rpcError(id, -32602, err.code, err.message, { category: "INVALID_ARGUMENTS" });
      }
      throw err;
    }
  }

  /**
   * Start an audited, guarded surface call. `finish` appends the audit
   * record and returns the response; every exit path must go through
   * it so no attempt escapes the log.
   */
  /**
   * Resolve one call's W3C trace propagation: a valid incoming
   * context mints a child span (audit fields + result/notification
   * `_meta`); a malformed one names `INVALID_TRACE_CONTEXT` in
   * both places and the request still runs; no context, no trace
   * fields at all. Runs before auth and rate limiting and grants
   * nothing — rejected calls audit with their trace ids.
   */
  private tracePropagation(params: unknown): {
    audit: Partial<ToolCallAuditRecord>;
    meta?: Record<string, unknown>;
    child?: ChildTraceContext;
  } {
    const extraction = extractTraceContext(params);
    if (extraction.kind === "none") return { audit: {} };
    if (extraction.kind === "invalid") {
      return {
        audit: { traceContextError: extraction.code },
        meta: { traceContextError: extraction.code, traceContextErrorReason: extraction.reason },
      };
    }
    const child = childTraceContext(extraction.context);
    return {
      audit: {
        traceId: child.traceId,
        spanId: child.spanId,
        parentSpanId: child.parentSpanId,
        sampled: child.sampled,
        ...(child.tracestateTruncated ? { tracestateTruncated: true } : {}),
      },
      meta: traceMeta(child),
      child,
    };
  }

  private beginAudited(
    params: unknown,
    action: AuditAction,
    target: string,
    argsForHash: unknown,
    traceAudit: Partial<ToolCallAuditRecord> = {},
  ): {
    keyFingerprint: string;
    finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string;
    noteAuth: (info: {
      authMethod: "api-key" | "oauth-bearer";
      principal?: string;
      scopes?: string[];
      scopeDecision?: "granted" | "insufficient";
    }) => void;
    noteIdempotency: (info: Partial<ToolCallAuditRecord>) => void;
    callerScope: () => string;
  } {
    const startedAtMs = this.now();
    let keyFingerprint = fingerprintApiKey(isRecord(params) ? params.apiKey : undefined);
    const argsHash = hashArguments(argsForHash);
    let authInfo: {
      authMethod?: "api-key" | "oauth-bearer";
      principal?: string;
      scopes?: string[];
      scopeDecision?: "granted" | "insufficient";
    } = {};
    const noteAuth = (info: typeof authInfo & { authMethod: "api-key" | "oauth-bearer" }): void => {
      authInfo = { ...info, ...(info.scopes !== undefined ? { scopes: [...info.scopes] } : {}) };
      if (info.principal !== undefined) {
        keyFingerprint = fingerprintApiKey(`oauth:${info.principal}`);
      }
    };
    let idempotencyInfo: Partial<ToolCallAuditRecord> = {};
    const noteIdempotency = (info: Partial<ToolCallAuditRecord>): void => {
      idempotencyInfo = { ...idempotencyInfo, ...info };
    };
    // The authenticated caller an idempotency key is scoped to:
    // the OAuth principal when a bearer token authenticated, else
    // the API-key fingerprint. Only meaningful after auth succeeds.
    const callerScope = (): string =>
      authInfo.principal !== undefined
        ? `oauth-bearer:${fingerprintApiKey(`oauth:${authInfo.principal}`)}`
        : `api-key:${keyFingerprint}`;
    const finish = (response: string, outcome: ToolCallOutcome, errorCode?: string): string => {
      const auditRecord = this.auditLog.append({
        at: new Date(startedAtMs).toISOString(),
        action,
        keyFingerprint,
        tool: target,
        argsHash,
        outcome,
        ...authInfo,
        ...traceAudit,
        ...idempotencyInfo,
        durationMs: Math.max(0, this.now() - startedAtMs),
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
      this.metrics?.observeAudit(auditRecord);
      // The audit ring just changed, so subscribed audit views are
      // stale. Notification carries the URI only; delivery failure
      // is counted by the hub and never affects this response.
      for (const uri of this.notifications.subscriptions()) {
        if (uri.startsWith("audit://recent")) {
          this.notifications.notifyResourceUpdated(uri);
        }
      }
      return response;
    };
    return { keyFingerprint, finish, noteAuth, noteIdempotency, callerScope };
  }

  /**
   * Auth, then rate limit. Returns the blocking error response, or
   * null when the call may proceed. Rate limiting runs after auth
   * (failed attempts never consume an authenticated key's quota) and
   * before execution (an over-limit call must not run).
   */
  private authAndRateLimit(
    id: JsonRpcId,
    params: unknown,
    keyFingerprint: string,
    finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string,
    auth: {
      context?: RequestAuthContext | undefined;
      requiredScopes?: readonly string[];
      noteAuth?: (info: {
        authMethod: "api-key" | "oauth-bearer";
        principal?: string;
        scopes?: string[];
        scopeDecision?: "granted" | "insufficient";
      }) => void;
    } = {},
  ): string | null {
    const authenticated = this.authenticate(id, params, keyFingerprint, finish, auth);
    if ("blocked" in authenticated) return authenticated.blocked;
    return this.rateLimitBlocked(id, authenticated.bucketKey, finish);
  }

  /**
   * Authenticate one guarded call (bearer token when presented,
   * else the per-call API key), without touching the rate limiter.
   * Returns the blocking error response, or the rate-limit bucket
   * key for the authenticated credential. Split from the rate
   * limit so a keyed `tools/call` can authenticate, consult the
   * idempotency store, and only spend execution quota when the
   * tool will actually run — a replay must not be rate-limited
   * out of the result it already paid for.
   */
  private authenticate(
    id: JsonRpcId,
    params: unknown,
    keyFingerprint: string,
    finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string,
    auth: {
      context?: RequestAuthContext | undefined;
      requiredScopes?: readonly string[];
      noteAuth?: (info: {
        authMethod: "api-key" | "oauth-bearer";
        principal?: string;
        scopes?: string[];
        scopeDecision?: "granted" | "insufficient";
      }) => void;
    } = {},
  ): { blocked: string } | { bucketKey: string } {
    let bucketKey = keyFingerprint;
    const authorization = auth.context?.authorization;
    if (authorization !== undefined) {
      // A presented bearer token must validate on its own: falling
      // back to the API key would let an expired or under-scoped
      // token ride on a second credential.
      if (this.oauth === null) {
        auth.noteAuth?.({ authMethod: "oauth-bearer" });
        return { blocked: finish(
          rpcError(
            id,
            -32001,
            "OAUTH_NOT_CONFIGURED",
            "bearer token presented but OAuth is not configured on this server",
            { category: "AUTH_FAILED", httpStatus: 401 },
          ),
          "AUTH_FAILED",
          "OAUTH_NOT_CONFIGURED",
        ) };
      }
      const requiredScopes = auth.requiredScopes ?? [];
      const decision = this.oauth.authorize(authorization, requiredScopes);
      if (!decision.authorized) {
        auth.noteAuth?.({
          authMethod: "oauth-bearer",
          ...(decision.principal !== undefined ? { principal: decision.principal } : {}),
          ...(decision.scopes !== undefined ? { scopes: decision.scopes } : {}),
          ...(decision.code === "INSUFFICIENT_SCOPE"
            ? { scopeDecision: "insufficient" as const }
            : {}),
        });
        return { blocked: finish(
          rpcError(
            id,
            decision.status === 403 ? INSUFFICIENT_SCOPE_CODE : -32001,
            decision.code,
            decision.message,
            {
              category: "AUTH_FAILED",
              httpStatus: decision.status,
              wwwAuthenticate: decision.wwwAuthenticate,
              requiredScopes: decision.requiredScopes,
              missingScopes: decision.missingScopes,
            },
          ),
          "AUTH_FAILED",
          decision.code,
        ) };
      }
      auth.noteAuth?.({
        authMethod: "oauth-bearer",
        principal: decision.principal,
        scopes: decision.scopes,
        ...(requiredScopes.length > 0 ? { scopeDecision: "granted" as const } : {}),
      });
      bucketKey = fingerprintApiKey(`oauth:${decision.principal}`);
    } else {
      if (!verifyApiKey(this.apiKey, isRecord(params) ? params.apiKey : undefined)) {
        return { blocked: finish(
          rpcError(id, -32001, "UNAUTHORIZED", "missing or incorrect API key", {
            category: "AUTH_FAILED",
          }),
          "AUTH_FAILED",
          "UNAUTHORIZED",
        ) };
      }
      auth.noteAuth?.({ authMethod: "api-key" });
    }
    return { bucketKey };
  }

  /** Spend one rate-limit token, or return the blocking response. */
  private rateLimitBlocked(
    id: JsonRpcId,
    bucketKey: string,
    finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string,
  ): string | null {
    if (this.rateLimiter !== null) {
      const decision = this.rateLimiter.tryAcquire(bucketKey);
      if (!decision.allowed) {
        return finish(
          rpcError(id, -32003, "RATE_LIMITED", "rate limit exceeded for this credential", {
            category: "RATE_LIMITED",
            retryAfterMs: decision.retryAfterMs,
          }),
          "RATE_LIMITED",
          "RATE_LIMITED",
        );
      }
    }
    return null;
  }
  private listResources(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(params, "RESOURCE_READ", "resources/list", {});
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return blocked;
    if (params !== undefined && !isRecord(params)) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "resources/list params must be an object", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const page = this.parsePageParams(params);
    if ("error" in page) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", page.error, { category: "INVALID_ARGUMENTS" }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    try {
      const { items, nextCursor } = paginate(
        "resources/list",
        listResources(this.engine.listTasks()),
        { ...page, maxPageSize: this.maxPageSize },
      );
      return finish(
        result(id, { resources: items, ...(nextCursor !== undefined ? { nextCursor } : {}) }),
        "SUCCESS",
      );
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        return finish(
          rpcError(id, -32602, err.code, err.message, { category: "INVALID_ARGUMENTS" }),
          "INVALID_ARGUMENTS",
          err.code,
        );
      }
      throw err;
    }
  }

  private readResource(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const uri = isRecord(params) && typeof params.uri === "string" ? params.uri : undefined;
    const schemeMatch = uri !== undefined ? /^([a-z][a-z0-9+.-]*):\/\//.exec(uri) : null;
    const target = uri === undefined ? "(missing)" : `resource:${schemeMatch?.[1] ?? "unknown"}`;
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(
      params,
      "RESOURCE_READ",
      target,
      uri === undefined ? null : { uri },
    );
    if (uri === undefined || uri === "") {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "resources/read requires params.uri", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return blocked;
    const record = params as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "apiKey" && key !== "uri" && key !== "_meta") {
        return finish(
          rpcError(id, -32602, "INVALID_PARAMS", `unknown argument: ${key}`, {
            category: "INVALID_ARGUMENTS",
          }),
          "INVALID_ARGUMENTS",
          "INVALID_PARAMS",
        );
      }
    }
    let parsed;
    try {
      parsed = parseResourceUri(uri);
    } catch (err) {
      if (err instanceof ResourceUriError) {
        return finish(
          rpcError(id, -32602, err.code, err.message, { category: "INVALID_ARGUMENTS" }),
          "INVALID_ARGUMENTS",
          err.code,
        );
      }
      throw err;
    }
    try {
      const payload =
        parsed.kind === "task"
          ? this.engine.getTask(parsed.taskId)
          : parsed.kind === "settlement"
            ? this.engine.settlementStatus(parsed.taskId)
            : {
                entries: this.auditLog.recent(parsed.limit),
                droppedCount: this.auditLog.droppedCount,
                capacity: this.auditLog.capacity,
              };
      return finish(
        result(id, {
          contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: JSON.stringify(payload) }],
        }),
        "SUCCESS",
      );
    } catch (err) {
      if (err instanceof EngineError) {
        return finish(
          rpcError(id, RESOURCE_NOT_FOUND_CODE, "RESOURCE_NOT_FOUND", err.message, {
            category: "TOOL_EXECUTION_FAILED",
          }),
          "TOOL_EXECUTION_FAILED",
          "RESOURCE_NOT_FOUND",
        );
      }
      throw err;
    }
  }


  /**
   * `resources/subscribe` / `resources/unsubscribe`: guarded and
   * audited like a resource read. The URI must be a concrete
   * resource that exists right now (a template instance such as
   * `task://task-1`, or `audit://recent[/<limit>]`); malformed URIs
   * fail with `INVALID_RESOURCE_URI`, well-formed URIs with no
   * record with `RESOURCE_NOT_FOUND`. Without a notification sink
   * both fail closed with `SUBSCRIPTIONS_UNAVAILABLE` — the
   * advertised capability already said so. Subscribe and
   * unsubscribe are idempotent.
   */
  private subscribeResource(id: JsonRpcId, params: unknown, subscribe: boolean, authContext?: RequestAuthContext): string {
    const method = subscribe ? "resources/subscribe" : "resources/unsubscribe";
    const uri = isRecord(params) && typeof params.uri === "string" ? params.uri : undefined;
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(
      params,
      "RESOURCE_READ",
      method,
      uri === undefined ? null : { uri },
    );
    if (uri === undefined || uri === "") {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", `${method} requires params.uri`, {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return blocked;
    const record = params as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "apiKey" && key !== "uri" && key !== "_meta") {
        return finish(
          rpcError(id, -32602, "INVALID_PARAMS", `unknown argument: ${key}`, {
            category: "INVALID_ARGUMENTS",
          }),
          "INVALID_ARGUMENTS",
          "INVALID_PARAMS",
        );
      }
    }
    if (!this.notifications.transportWired) {
      return finish(
        rpcError(
          id,
          SUBSCRIPTIONS_UNAVAILABLE_CODE,
          "SUBSCRIPTIONS_UNAVAILABLE",
          "no notification transport is wired, so subscriptions cannot be delivered",
          { category: "TOOL_EXECUTION_FAILED" },
        ),
        "TOOL_EXECUTION_FAILED",
        "SUBSCRIPTIONS_UNAVAILABLE",
      );
    }
    let parsed;
    try {
      parsed = parseResourceUri(uri);
    } catch (err) {
      if (err instanceof ResourceUriError) {
        return finish(
          rpcError(id, -32602, err.code, err.message, { category: "INVALID_ARGUMENTS" }),
          "INVALID_ARGUMENTS",
          err.code,
        );
      }
      throw err;
    }
    if (parsed.kind !== "audit-recent") {
      try {
        this.engine.getTask(parsed.taskId);
      } catch (err) {
        if (err instanceof EngineError) {
          return finish(
            rpcError(id, RESOURCE_NOT_FOUND_CODE, "RESOURCE_NOT_FOUND", err.message, {
              category: "TOOL_EXECUTION_FAILED",
            }),
            "TOOL_EXECUTION_FAILED",
            "RESOURCE_NOT_FOUND",
          );
        }
        throw err;
      }
    }
    if (subscribe) {
      this.notifications.subscribe(uri);
    } else {
      this.notifications.unsubscribe(uri);
    }
    return finish(result(id, {}), "SUCCESS");
  }

  private getPrompt(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const name = isRecord(params) && typeof params.name === "string" ? params.name : undefined;
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(
      params,
      "PROMPT_GET",
      name ?? "(missing)",
      isRecord(params) ? (params.arguments ?? null) : null,
    );
    if (name === undefined) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "prompts/get requires params.name", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return blocked;
    const record = params as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "name" && key !== "apiKey" && key !== "arguments" && key !== "_meta") {
        return finish(
          rpcError(id, -32602, "INVALID_PARAMS", `unknown argument: ${key}`, {
            category: "INVALID_ARGUMENTS",
          }),
          "INVALID_ARGUMENTS",
          "INVALID_PARAMS",
        );
      }
    }
    const definition = this.prompts.find((p) => p.name === name);
    if (definition === undefined) {
      return finish(
        rpcError(id, -32002, "UNKNOWN_PROMPT", `unknown prompt: ${name}`, {
          category: "UNKNOWN_TOOL",
        }),
        "UNKNOWN_TOOL",
        "UNKNOWN_PROMPT",
      );
    }
    const rawArgs = record.arguments === undefined ? {} : record.arguments;
    if (!isRecord(rawArgs)) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "params.arguments must be an object", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    let args: Record<string, string>;
    try {
      args = validatePromptArguments(definition, rawArgs);
    } catch (err) {
      if (err instanceof PromptArgumentError) {
        return finish(
          rpcError(id, -32602, "INVALID_PARAMS", err.message, { category: "INVALID_ARGUMENTS" }),
          "INVALID_ARGUMENTS",
          "INVALID_PARAMS",
        );
      }
      throw err;
    }
    const renderer = this.customPrompts.get(name);
    if (renderer !== undefined) {
      let text: unknown;
      try {
        text = renderer(args);
      } catch (err) {
        const message = err instanceof Error ? err.message : "prompt renderer failed";
        return finish(
          rpcError(id, -32603, "PROMPT_RENDER_FAILED", message, {
            category: "TOOL_EXECUTION_FAILED",
          }),
          "TOOL_EXECUTION_FAILED",
          "PROMPT_RENDER_FAILED",
        );
      }
      if (typeof text !== "string") {
        return finish(
          rpcError(id, -32603, "PROMPT_RENDER_FAILED", "prompt renderer must return a string", {
            category: "TOOL_EXECUTION_FAILED",
          }),
          "TOOL_EXECUTION_FAILED",
          "PROMPT_RENDER_FAILED",
        );
      }
      return finish(
        result(id, {
          description: definition.description,
          messages: [{ role: "user", content: { type: "text", text } }],
        }),
        "SUCCESS",
      );
    }
    try {
      const task = this.engine.getTask(args.taskId as string);
      const settlement = this.engine.settlementStatus(task.id);
      return finish(
        result(id, {
          description: definition.description,
          messages: [
            { role: "user", content: { type: "text", text: renderPrompt(name, task, settlement, args) } },
          ],
        }),
        "SUCCESS",
      );
    } catch (err) {
      if (err instanceof EngineError) {
        return finish(
          rpcError(id, RESOURCE_NOT_FOUND_CODE, err.code, err.message, {
            category: "TOOL_EXECUTION_FAILED",
          }),
          "TOOL_EXECUTION_FAILED",
          err.code,
        );
      }
      throw err;
    }
  }

  /**
   * `completion/complete`: prefix-complete a prompt argument
   * (`ref: { type: "ref/prompt", name }`) or a resource template
   * variable (`ref: { type: "ref/resource", uri }`) against the
   * candidate sets in `surface.ts`. Completion returns engine data
   * (existing task ids), so it is guarded and audited like the
   * surface it completes for: `PROMPT_GET` for prompt refs,
   * `RESOURCE_READ` for resource refs, with the usual outcome
   * categories. Values are capped at `maxCompletionValues`; `total`
   * counts every prefix match and `hasMore` says the cap cut some.
   */
  private complete(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const record = isRecord(params) ? params : undefined;
    const ref = record !== undefined && isRecord(record.ref) ? record.ref : undefined;
    const isPromptRef = ref?.type === "ref/prompt";
    const target =
      ref === undefined
        ? "(missing)"
        : isPromptRef
          ? `completion:prompt:${typeof ref.name === "string" ? ref.name : "(missing)"}`
          : `completion:resource:${typeof ref.uri === "string" ? ref.uri : "(missing)"}`;
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(
      params,
      isPromptRef ? "PROMPT_GET" : "RESOURCE_READ",
      target,
      record !== undefined ? { ref: record.ref ?? null, argument: record.argument ?? null } : null,
    );
    const invalid = (message: string, code = "INVALID_PARAMS"): string =>
      finish(
        rpcError(id, -32602, code, message, { category: "INVALID_ARGUMENTS" }),
        "INVALID_ARGUMENTS",
        code,
      );
    if (record === undefined || ref === undefined) {
      return invalid("completion/complete requires params.ref");
    }
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return blocked;
    for (const key of Object.keys(record)) {
      if (key !== "ref" && key !== "argument" && key !== "context" && key !== "apiKey" && key !== "_meta") {
        return invalid(`unknown argument: ${key}`);
      }
    }
    if (record.context !== undefined) {
      const context = record.context;
      if (!isRecord(context)) return invalid("params.context must be an object");
      for (const key of Object.keys(context)) {
        if (key !== "arguments") return invalid(`unknown context argument: ${key}`);
      }
      if (context.arguments !== undefined) {
        if (!isRecord(context.arguments)) return invalid("params.context.arguments must be an object");
        for (const value of Object.values(context.arguments)) {
          if (typeof value !== "string") return invalid("params.context.arguments values must be strings");
        }
      }
    }
    const argument = isRecord(record.argument) ? record.argument : undefined;
    if (
      argument === undefined ||
      typeof argument.name !== "string" ||
      argument.name === "" ||
      typeof argument.value !== "string"
    ) {
      return invalid("completion/complete requires params.argument { name, value }");
    }
    for (const key of Object.keys(argument)) {
      if (key !== "name" && key !== "value") return invalid(`unknown argument field: ${key}`);
    }
    const tasks = this.engine.listTasks();
    let candidates: string[] | undefined;
    if (isPromptRef) {
      for (const key of Object.keys(ref)) {
        if (key !== "type" && key !== "name") return invalid(`unknown ref field: ${key}`);
      }
      if (typeof ref.name !== "string" || ref.name === "") {
        return invalid("ref/prompt requires ref.name");
      }
      const definition = this.prompts.find((p) => p.name === ref.name);
      if (definition === undefined) {
        return finish(
          rpcError(id, -32002, "UNKNOWN_PROMPT", `unknown prompt: ${ref.name}`, {
            category: "UNKNOWN_TOOL",
          }),
          "UNKNOWN_TOOL",
          "UNKNOWN_PROMPT",
        );
      }
      candidates = this.customPrompts.has(ref.name)
        ? definition.arguments.some((a) => a.name === argument.name)
          ? argument.name === "taskId"
            ? tasks.map((t) => t.id)
            : []
          : undefined
        : promptArgumentCandidates(ref.name, argument.name, tasks);
      if (candidates === undefined) {
        return invalid(`unknown argument for prompt ${ref.name}: ${argument.name}`);
      }
    } else if (ref.type === "ref/resource") {
      for (const key of Object.keys(ref)) {
        if (key !== "type" && key !== "uri") return invalid(`unknown ref field: ${key}`);
      }
      if (typeof ref.uri !== "string" || ref.uri === "") {
        return invalid("ref/resource requires ref.uri");
      }
      if (!RESOURCE_TEMPLATES.some((t) => t.uriTemplate === ref.uri)) {
        return invalid(`unknown resource template: ${ref.uri}`, "UNKNOWN_RESOURCE_TEMPLATE");
      }
      candidates = resourceTemplateCandidates(ref.uri, argument.name, tasks);
      if (candidates === undefined) {
        return invalid(`template ${ref.uri} has no variable: ${argument.name}`);
      }
    } else {
      return invalid(`unknown ref type: ${String(ref.type)}`);
    }
    const prefix = argument.value;
    const matches = candidates.filter((candidate) => candidate.startsWith(prefix));
    const values = matches.slice(0, this.maxCompletionValues);
    return finish(
      result(id, {
        completion: { values, total: matches.length, hasMore: matches.length > values.length },
      }),
      "SUCCESS",
    );
  }

  /** Client capabilities as negotiated in the last `initialize` (all false before it). */
  clientCapabilities(): ClientCapabilities {
    return { ...this.capabilities };
  }

  /** Roots from the last successful `roots/list`, or null when never fetched / invalidated. */
  cachedRoots(): WorkspaceRoot[] | null {
    return this.rootsCache === null ? null : this.rootsCache.map((r) => ({ ...r }));
  }

  private auditClientRequest(
    action: "ELICITATION" | "ROOTS_LIST" | "SAMPLING",
    target: string,
    argsHash: string,
    startedAtMs: number,
    outcome: ToolCallOutcome,
    errorCode?: string,
  ): void {
    const auditRecord = this.auditLog.append({
      at: new Date(startedAtMs).toISOString(),
      action,
      keyFingerprint: "none",
      tool: target,
      argsHash,
      outcome,
      durationMs: Math.max(0, this.now() - startedAtMs),
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
    this.metrics?.observeAudit(auditRecord);
  }

  private async requestClient(
    method: string,
    params: unknown,
    timeoutCode: string,
  ): Promise<unknown> {
    if (this.clientRequest === undefined) {
      throw new ClientCapabilityError(
        "CLIENT_TRANSPORT_UNAVAILABLE",
        `no client transport is wired, so ${method} cannot be sent`,
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.clientRequest(method, params),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new ClientCapabilityError(
                  timeoutCode,
                  `${method} timed out after ${this.clientRequestTimeoutMs}ms`,
                ),
              ),
            this.clientRequestTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Ask the user for structured input via `elicitation/create`.
   * Fail-closed at every step: undeclared form capability or missing
   * transport throws before anything is sent, a requested schema
   * outside the supported subset throws before sending, and the
   * client's answer is re-validated against that schema. The audit
   * record carries the schema hash and the three-state outcome only
   * — never the user's input.
   */
  async elicit(message: string, requestedSchema: ElicitationSchema): Promise<ElicitationResult> {
    const schema = validateElicitationSchema(requestedSchema);
    const schemaHash = elicitationSchemaHash(schema);
    const startedAtMs = this.now();
    try {
      if (typeof message !== "string" || message === "") {
        throw new ClientCapabilityError(
          "ELICITATION_INVALID_SCHEMA",
          "elicitation message must be a non-empty string",
        );
      }
      if (!this.capabilities.elicitationForm) {
        throw new ClientCapabilityError(
          "ELICITATION_NOT_SUPPORTED",
          "client did not declare the elicitation form capability in initialize",
        );
      }
      const raw = await this.requestClient(
        "elicitation/create",
        { message, requestedSchema: schema },
        "ELICITATION_TIMEOUT",
      );
      const validated = validateElicitationResult(raw, schema);
      this.auditClientRequest(
        "ELICITATION",
        `elicitation:create:${validated.action}`,
        schemaHash,
        startedAtMs,
        "SUCCESS",
      );
      return validated;
    } catch (err) {
      const code = err instanceof ClientCapabilityError ? err.code : "ELICITATION_FAILED";
      this.auditClientRequest(
        "ELICITATION",
        "elicitation:create:error",
        schemaHash,
        startedAtMs,
        "TOOL_EXECUTION_FAILED",
        code,
      );
      throw err;
    }
  }

  /**
   * Fetch (and cache) the client's workspace roots via `roots/list`.
   * The cache is invalidated by `notifications/roots/list_changed`
   * and by a fresh `initialize`; pass `force` to refetch anyway.
   * Undeclared roots capability fails closed before sending.
   */
  async listRoots(force = false): Promise<WorkspaceRoot[]> {
    if (!force && this.rootsCache !== null) return this.rootsCache.map((r) => ({ ...r }));
    const startedAtMs = this.now();
    try {
      if (!this.capabilities.roots) {
        throw new ClientCapabilityError(
          "ROOTS_NOT_SUPPORTED",
          "client did not declare the roots capability in initialize",
        );
      }
      const raw = await this.requestClient("roots/list", {}, "ROOTS_TIMEOUT");
      const roots = parseRootsResult(raw);
      this.rootsCache = roots;
      this.auditClientRequest(
        "ROOTS_LIST",
        "roots/list",
        hashArguments({ rootUris: roots.map((r) => r.uri) }),
        startedAtMs,
        "SUCCESS",
      );
      return roots.map((r) => ({ ...r }));
    } catch (err) {
      const code = err instanceof ClientCapabilityError ? err.code : "ROOTS_FAILED";
      this.auditClientRequest(
        "ROOTS_LIST",
        "roots/list",
        hashArguments(null),
        startedAtMs,
        "TOOL_EXECUTION_FAILED",
        code,
      );
      throw err;
    }
  }

  /**
   * Ask the client's model for a completion via
   * `sampling/createMessage`. Fail-closed at every step: a request
   * outside the supported text-only subset throws before sending, an
   * undeclared sampling capability or missing transport throws
   * before anything is sent, and the client's reply is re-validated
   * (assistant role, named model, text-only content) before it
   * reaches the caller. The audit record carries the request hash
   * and the producing model only — never prompt or completion text.
   */
  async sample(request: SamplingRequest): Promise<SamplingResult> {
    const validated = validateSamplingRequest(request);
    const requestHash = samplingRequestHash(validated);
    const startedAtMs = this.now();
    try {
      if (!this.capabilities.sampling) {
        throw new ClientCapabilityError(
          "SAMPLING_NOT_SUPPORTED",
          "client did not declare the sampling capability in initialize",
        );
      }
      const raw = await this.requestClient(
        "sampling/createMessage",
        validated,
        "SAMPLING_TIMEOUT",
      );
      const result = validateSamplingResult(raw);
      this.auditClientRequest(
        "SAMPLING",
        `sampling:createMessage:${result.model}`,
        requestHash,
        startedAtMs,
        "SUCCESS",
      );
      return result;
    } catch (err) {
      const code = err instanceof ClientCapabilityError ? err.code : "SAMPLING_FAILED";
      this.auditClientRequest(
        "SAMPLING",
        "sampling:createMessage:error",
        requestHash,
        startedAtMs,
        "TOOL_EXECUTION_FAILED",
        code,
      );
      throw err;
    }
  }

  /**
   * Async entry point: identical to `handleLine`, except a
   * `task.create` call missing `title` and/or `amountCents` first
   * elicits the missing fields from the user when the client
   * declared elicitation form support. Auth is verified before the
   * user is prompted (an unauthenticated call never elicits), the
   * elicited values merge into the arguments and the call then runs
   * through the normal audited, rate-limited path. Decline/cancel
   * returns a tool error and the tool never executes.
   *
   * The request is registered as in flight for the whole call, so
   * a `notifications/cancelled` that arrives while the elicitation
   * round-trip is outstanding marks it cancelled: the tool then
   * does not execute and no response is sent for the request, as
   * the MCP specification requires. The cancelled attempt is still
   * audited (`REQUEST_CANCELLED`); the client's reason is not
   * stored.
   */
  async handleLineAsync(line: string, authContext?: RequestAuthContext): Promise<string | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return this.handleLine(line, authContext);
    }
    if (
      !isRecord(parsed) ||
      (typeof parsed.id !== "string" && typeof parsed.id !== "number")
    ) {
      // Notifications (including notifications/cancelled) and
      // malformed lines take the synchronous path.
      return this.handleLine(line, authContext);
    }
    const id = parsed.id;
    const tracked = this.requestTracker.begin(id);
    try {
      const response = await this.handleLineAsyncInner(line, parsed, authContext);
      return this.requestTracker.isCancelled(id) ? null : response;
    } finally {
      if (tracked) this.requestTracker.end(id);
    }
  }

  private async handleLineAsyncInner(
    line: string,
    parsed: Record<string, unknown>,
    authContext?: RequestAuthContext,
  ): Promise<string | null> {
    if (
      !isRecord(parsed) ||
      parsed.method !== "tools/call" ||
      !isRecord(parsed.params) ||
      parsed.params.name !== "task.create" ||
      !this.capabilities.elicitationForm ||
      this.clientRequest === undefined ||
      !(
        verifyApiKey(this.apiKey, parsed.params.apiKey) ||
        (authContext?.authorization !== undefined &&
          this.oauth !== null &&
          this.oauth.authorize(authContext.authorization, ["task:write"]).authorized)
      )
    ) {
      return this.handleLine(line, authContext);
    }
    const args = isRecord(parsed.params.arguments) ? parsed.params.arguments : {};
    const missing = (["title", "amountCents"] as const).filter((f) => args[f] === undefined);
    if (missing.length === 0) return this.handleLine(line, authContext);
    const progress = parseProgressToken(parsed.params);
    if ("error" in progress) return this.handleLine(line, authContext); // audited INVALID_PARAMS there
    const properties: ElicitationSchema["properties"] = {};
    if (missing.includes("title")) {
      properties.title = { type: "string", title: "Task title", minLength: 1, maxLength: 200 };
    }
    if (missing.includes("amountCents")) {
      properties.amountCents = {
        type: "integer",
        title: "Amount (cents)",
        minimum: 0,
      };
    }
    const id: JsonRpcId =
      typeof parsed.id === "string" || typeof parsed.id === "number" ? parsed.id : null;
    const trace = this.tracePropagation(parsed.params);
    if (progress.token !== undefined) {
      this.notifications.notifyProgress(
        progress.token,
        { progress: 0, total: 2, message: "waiting for user input" },
        trace.meta,
      );
    }
    // Field names only: what is missing is operational metadata,
    // the values the user is about to type are not logged.
    this.notifications.notifyLog(
      "info",
      "elicitation",
      { event: "elicitation_wait", tool: "task.create", missing: [...missing] },
      trace.meta,
    );
    let elicited: ElicitationResult;
    try {
      elicited = await this.elicit(
        `task.create is missing ${missing.join(" and ")}; please provide ${missing.length === 1 ? "it" : "them"}.`,
        { type: "object", properties, required: [...missing] },
      );
    } catch (err) {
      const code = err instanceof ClientCapabilityError ? err.code : "ELICITATION_FAILED";
      const message = err instanceof Error ? err.message : "elicitation failed";
      if (progress.token !== undefined) this.notifications.finishProgress(progress.token);
      return result(id, toolError(code, message, {}, trace.meta));
    }
    if (elicited.action !== "accept") {
      const code = elicited.action === "decline" ? "ELICITATION_DECLINED" : "ELICITATION_CANCELLED";
      const { finish } = this.beginAudited(
        parsed.params,
        "TOOL_CALL",
        "task.create",
        args,
        trace.audit,
      );
      if (progress.token !== undefined) this.notifications.finishProgress(progress.token);
      return finish(
        result(
          id,
          toolError(
            code,
            `user ${elicited.action}d the elicitation; task.create did not run`,
            {},
            trace.meta,
          ),
        ),
        "TOOL_EXECUTION_FAILED",
        code,
      );
    }
    if (id !== null && this.requestTracker.isCancelled(id)) {
      // Cancelled while waiting: the tool never executes and no
      // response is sent. The attempt is audited; the client's
      // cancellation reason is not stored.
      const { finish } = this.beginAudited(
        parsed.params,
        "TOOL_CALL",
        "task.create",
        args,
        trace.audit,
      );
      finish("", "TOOL_EXECUTION_FAILED", "REQUEST_CANCELLED");
      if (progress.token !== undefined) this.notifications.finishProgress(progress.token);
      return null;
    }
    const merged = {
      ...parsed,
      params: {
        ...parsed.params,
        arguments: { ...args, ...(elicited.content ?? {}) },
      },
    };
    return this.handleLine(JSON.stringify(merged), authContext);
  }

  /**
   * Shared head of the guarded `tasks/*` methods: parse the taskId
   * fail-closed, then auth + rate limit, audited under `MCP_TASK`
   * labeled by method (the task id itself is covered by the
   * argument hash, never stored). Returns the blocking response,
   * or the parsed taskId with the audit `finish`.
   */
  private beginTaskMethod(
    id: JsonRpcId,
    method: string,
    params: unknown,
    authContext?: RequestAuthContext,
  ):
    | { blocked: string }
    | {
        taskId: string;
        finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string;
      } {
    const parsed = parseTaskIdParams(method, params);
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(
      params,
      "MCP_TASK",
      method,
      "error" in parsed ? null : { taskId: parsed.taskId },
    );
    if ("error" in parsed) {
      return {
        blocked: finish(
          rpcError(id, -32602, "INVALID_PARAMS", parsed.error, {
            category: "INVALID_ARGUMENTS",
          }),
          "INVALID_ARGUMENTS",
          "INVALID_PARAMS",
        ),
      };
    }
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return { blocked };
    this.sweepExpiredTasks();
    return { taskId: parsed.taskId, finish };
  }

  /** Named task-lookup failure (`TASK_NOT_FOUND` / `TASK_EXPIRED`) as a response. */
  private taskLookupError(
    id: JsonRpcId,
    taskId: string,
    lookup: "expired" | undefined,
    finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string,
  ): string {
    if (lookup === "expired") {
      return finish(
        rpcError(
          id,
          TASK_EXPIRED_CODE,
          "TASK_EXPIRED",
          `task ${taskId} expired: its ttl retention window has passed and the result is gone`,
          { category: "TOOL_EXECUTION_FAILED" },
        ),
        "TOOL_EXECUTION_FAILED",
        "TASK_EXPIRED",
      );
    }
    return finish(
      rpcError(id, TASK_NOT_FOUND_CODE, "TASK_NOT_FOUND", `unknown task id: ${taskId}`, {
        category: "TOOL_EXECUTION_FAILED",
      }),
      "TOOL_EXECUTION_FAILED",
      "TASK_NOT_FOUND",
    );
  }

  /** `tasks/get`: poll one task's status. Guarded and audited like a tool call. */
  private getTask(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const begun = this.beginTaskMethod(id, "tasks/get", params, authContext);
    if ("blocked" in begun) return begun.blocked;
    const view = this.taskRegistry.get(begun.taskId);
    if (view === undefined || view === "expired") {
      return this.taskLookupError(id, begun.taskId, view, begun.finish);
    }
    return begun.finish(result(id, view), "SUCCESS");
  }

  /**
   * `tasks/result`: replay the stored outcome of a terminal task —
   * the tool result or JSON-RPC error exactly as the synchronous
   * call would have returned it. Never blocks: a working task
   * fails closed with `TASK_NOT_READY` (poll `tasks/get`), a
   * cancelled task with `TASK_CANCELLED`.
   */
  private taskResult(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const begun = this.beginTaskMethod(id, "tasks/result", params, authContext);
    if ("blocked" in begun) return begun.blocked;
    const outcome = this.taskRegistry.outcome(begun.taskId);
    if (outcome === undefined || outcome === "expired") {
      return this.taskLookupError(id, begun.taskId, outcome, begun.finish);
    }
    if (outcome === "working") {
      return begun.finish(
        rpcError(
          id,
          TASK_NOT_READY_CODE,
          "TASK_NOT_READY",
          `task ${begun.taskId} is still working; poll tasks/get instead of blocking on tasks/result`,
          { category: "TOOL_EXECUTION_FAILED" },
        ),
        "TOOL_EXECUTION_FAILED",
        "TASK_NOT_READY",
      );
    }
    if (outcome === "cancelled") {
      return begun.finish(
        rpcError(id, TASK_CANCELLED_CODE, "TASK_CANCELLED", `task ${begun.taskId} was cancelled`, {
          category: "TOOL_EXECUTION_FAILED",
        }),
        "TOOL_EXECUTION_FAILED",
        "TASK_CANCELLED",
      );
    }
    if (outcome.kind === "result") {
      const structured = isRecord(outcome.value) ? outcome.value.structuredContent : undefined;
      const errorBody = isRecord(structured) ? structured.error : undefined;
      const domainCode =
        isRecord(errorBody) && typeof errorBody.code === "string" ? errorBody.code : undefined;
      const isError = isRecord(outcome.value) && outcome.value.isError === true;
      return begun.finish(
        result(id, outcome.value),
        isError ? "TOOL_EXECUTION_FAILED" : "SUCCESS",
        isError ? domainCode : undefined,
      );
    }
    const auditOutcome: ToolCallOutcome =
      outcome.category === "INVALID_ARGUMENTS" || outcome.category === "UNKNOWN_TOOL"
        ? outcome.category
        : "TOOL_EXECUTION_FAILED";
    return begun.finish(
      rpcError(id, outcome.code, outcome.name, outcome.message, {
        ...(outcome.category !== undefined
          ? { category: outcome.category as ToolErrorCategory }
          : {}),
      }),
      auditOutcome,
      outcome.name,
    );
  }

  /**
   * `tasks/cancel`: abandon a working task. The status flips to
   * `cancelled` immediately, the handler's abort signal fires (the
   * same cooperative signal `notifications/cancelled` drives), a
   * status notification is pushed when a sink is wired, and the
   * original call's audit record finalizes as `TASK_CANCELLED`. A
   * handler that finishes anyway has its result discarded and
   * counted. Cancelling a terminal task is idempotent.
   */
  private cancelTask(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const begun = this.beginTaskMethod(id, "tasks/cancel", params, authContext);
    if ("blocked" in begun) return begun.blocked;
    const wasWorking = this.taskRuntimes.has(begun.taskId);
    const view = this.taskRegistry.cancel(begun.taskId);
    if (view === undefined || view === "expired") {
      return this.taskLookupError(id, begun.taskId, view, begun.finish);
    }
    if (wasWorking && view.status === "cancelled") {
      this.taskRuntimes.get(begun.taskId)?.controller.abort();
      this.notifications.notifyTaskStatus(view);
      this.finalizeTaskRuntime(begun.taskId, "TOOL_EXECUTION_FAILED", "TASK_CANCELLED");
    }
    return begun.finish(result(id, view), "SUCCESS");
  }

  /**
   * `tasks/list`: page retained task handles, oldest first, with
   * the shared cursor scheme. The fingerprint covers the views as
   * they stand, so a status change between pages fails closed with
   * `INVALID_CURSOR` instead of returning a shifted page.
   */
  private listTasks(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const { keyFingerprint, finish, noteAuth } = this.beginAudited(params, "MCP_TASK", "tasks/list", {});
    const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, { context: authContext, noteAuth });
    if (blocked !== null) return blocked;
    const page = this.parsePageParams(params);
    if ("error" in page) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", page.error, { category: "INVALID_ARGUMENTS" }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    this.sweepExpiredTasks();
    try {
      const { items, nextCursor } = paginate("tasks/list", this.taskRegistry.list(), {
        ...page,
        maxPageSize: this.maxPageSize,
      });
      return finish(
        result(id, { tasks: items, ...(nextCursor !== undefined ? { nextCursor } : {}) }),
        "SUCCESS",
      );
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        return finish(
          rpcError(id, -32602, err.code, err.message, { category: "INVALID_ARGUMENTS" }),
          "INVALID_ARGUMENTS",
          err.code,
        );
      }
      throw err;
    }
  }

  /** Build the handler context for one call (synchronous or task-augmented). */
  private toolContext(
    id: JsonRpcId,
    toolName: string,
    progressToken: ProgressToken | undefined,
    controller: AbortController,
    trace?: { meta?: Record<string, unknown>; child?: ChildTraceContext },
    idempotencyKey?: string,
  ): ToolCallContext {
    return {
      requestId: id,
      ...(progressToken !== undefined ? { progressToken } : {}),
      ...(trace?.child !== undefined ? { traceContext: trace.child } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      reportProgress: (update) =>
        progressToken === undefined
          ? false
          : this.notifications.notifyProgress(progressToken, update, trace?.meta),
      log: (level, data, logger) =>
        this.notifications.notifyLog(level, logger ?? toolName, data, trace?.meta),
      isCancelled: () =>
        controller.signal.aborted ||
        (id !== null && this.requestTracker.isCancelled(id)),
      signal: controller.signal,
    };
  }

  /**
   * Run one tool and return its payload (or a promise of it, for an
   * async embedder handler under task-augmented execution). Throws
   * `ParamError` / `EngineError` / `ClientCapabilityError` / coded
   * errors for `mapToolError` to classify. With `allowAsync` false
   * an async handler is refused before its body runs, and a
   * promise-returning handler's promise is swallowed and refused —
   * a synchronous call can never await it, and silently serializing
   * a promise would fabricate an empty result.
   */
  private runTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolCallContext,
    allowAsync: boolean,
  ): unknown {
    switch (name) {
      case "task.create": {
        checkKeys(args, ["title", "amountCents", "currency"]);
        const currency = optString(args, "currency");
        const task = this.engine.createTask({
          title: reqString(args, "title"),
          amountCents: reqInt(args, "amountCents"),
          ...(currency !== undefined ? { currency } : {}),
        });
        // New task + settlement resources joined the registry.
        this.notifications.notifyListChanged("resources");
        return task;
      }
      case "task.advance": {
        checkKeys(args, ["id", "event"]);
        const event = reqString(args, "event");
        if (!(TASK_EVENTS as string[]).includes(event)) {
          throw new ParamError(`event must be one of: ${TASK_EVENTS.join(", ")}`);
        }
        const task = this.engine.advanceTask(
          reqString(args, "id"),
          event as (typeof TASK_EVENTS)[number],
        );
        this.notifications.notifyResourceUpdated(`task://${task.id}`);
        this.notifications.notifyResourceUpdated(`settlement://${task.id}`);
        return task;
      }
      case "task.get": {
        checkKeys(args, ["id"]);
        return this.engine.getTask(reqString(args, "id"));
      }
      case "escrow.quote": {
        checkKeys(args, ["amountCents", "feeBps", "currency"]);
        const feeBps = optInt(args, "feeBps");
        const currency = optString(args, "currency");
        return this.engine.quoteEscrow({
          amountCents: reqInt(args, "amountCents"),
          ...(feeBps !== undefined ? { feeBps } : {}),
          ...(currency !== undefined ? { currency } : {}),
        });
      }
      case "workspace.readText": {
        checkKeys(args, ["path", "maxBytes"]);
        const maxBytes = optInt(args, "maxBytes") ?? WORKSPACE_READ_MAX_BYTES;
        if (maxBytes < 1 || maxBytes > WORKSPACE_READ_MAX_BYTES) {
          throw new ParamError(`maxBytes must be between 1 and ${WORKSPACE_READ_MAX_BYTES}`);
        }
        const roots = this.rootsCache ?? [];
        // Lexical scope first, then realpath scope so a symlink
        // inside a root cannot point the read outside it.
        const scoped = resolveWithinRoots(reqString(args, "path"), roots);
        let real: string;
        try {
          real = realpathSync(scoped);
        } catch {
          throw new ClientCapabilityError("WORKSPACE_FILE_NOT_FOUND", `no such file: ${args.path as string}`);
        }
        const realRoots = roots.map((r) => {
          try {
            return { ...r, path: realpathSync(r.path) };
          } catch {
            return r;
          }
        });
        resolveWithinRoots(real, realRoots);
        const stat = statSync(real);
        if (!stat.isFile()) {
          throw new ClientCapabilityError("WORKSPACE_NOT_A_FILE", `not a regular file: ${args.path as string}`);
        }
        if (stat.size > maxBytes) {
          throw new ClientCapabilityError(
            "WORKSPACE_FILE_TOO_LARGE",
            `file is ${stat.size} bytes, over the ${maxBytes}-byte read cap`,
          );
        }
        const text = readFileSync(real, "utf8");
        return { path: real, bytes: stat.size, text };
      }
      case "settlement.status": {
        checkKeys(args, ["taskId"]);
        return this.engine.settlementStatus(reqString(args, "taskId"));
      }
      default: {
        const handler = this.customTools.get(name);
        if (handler === undefined) {
          const err = new Error(`unknown tool: ${name}`) as Error & { code: string };
          err.code = "UNKNOWN_TOOL";
          throw err;
        }
        if (!allowAsync && handler.constructor.name === "AsyncFunction") {
          const err = new Error(
            `tool ${name} is async and requires task-augmented execution (params.task)`,
          ) as Error & { code: string };
          err.code = "ASYNC_TOOL_REQUIRES_TASK";
          throw err;
        }
        const value = handler(args, context);
        if (
          !allowAsync &&
          typeof value === "object" &&
          value !== null &&
          typeof (value as { then?: unknown }).then === "function"
        ) {
          (value as Promise<unknown>).catch(() => {});
          const err = new Error(
            `tool ${name} returned a promise and requires task-augmented execution (params.task)`,
          ) as Error & { code: string };
          err.code = "ASYNC_TOOL_REQUIRES_TASK";
          throw err;
        }
        return value;
      }
    }
  }

  /**
   * Enforce the tool's declared `outputSchema` on a successful
   * payload. Throws `OutputSchemaViolationError` (mapped to an
   * `OUTPUT_SCHEMA_VIOLATION` tool error) so the non-conforming
   * payload never reaches the wire. No schema, no check.
   */
  private assertOutputConforms(toolName: string, value: unknown): void {
    const definition = this.tools.find((tool) => tool.name === toolName);
    if (definition?.outputSchema === undefined) return;
    const result = validateStructuredContent(definition.outputSchema, value);
    if (!result.valid) throw new OutputSchemaViolationError(toolName, result);
  }

  /**
   * Classify a tool failure into its audit outcome, named code,
   * wire outcome (tool result or JSON-RPC error), and structured
   * log record (tool name and error code only — never arguments,
   * which may carry secrets or user input).
   */
  private mapToolError(
    err: unknown,
    toolName: string,
    meta?: Record<string, unknown>,
  ): {
    auditOutcome: ToolCallOutcome;
    errorCode: string;
    outcome: TaskOutcome;
    log?: { level: LogLevel; code: string };
  } {
    if (err instanceof BackpressureError && err.code === QUEUE_WAIT_TIMEOUT) {
      return {
        auditOutcome: "RATE_LIMITED",
        errorCode: QUEUE_WAIT_TIMEOUT,
        outcome: {
          kind: "error",
          code: QUEUE_WAIT_TIMEOUT_CODE,
          name: QUEUE_WAIT_TIMEOUT,
          message: err.message,
          category: "RATE_LIMITED",
        },
        log: { level: "warning", code: QUEUE_WAIT_TIMEOUT },
      };
    }
    if (err instanceof ParamError) {
      return {
        auditOutcome: "INVALID_ARGUMENTS",
        errorCode: "INVALID_PARAMS",
        outcome: {
          kind: "error",
          code: -32602,
          name: "INVALID_PARAMS",
          message: err.message,
          category: "INVALID_ARGUMENTS",
        },
        log: { level: "warning", code: "INVALID_PARAMS" },
      };
    }
    const coded = err instanceof Error ? (err as unknown as { code?: unknown }).code : undefined;
    if (err instanceof Error && coded === "UNKNOWN_TOOL") {
      return {
        auditOutcome: "UNKNOWN_TOOL",
        errorCode: "UNKNOWN_TOOL",
        outcome: {
          kind: "error",
          code: -32002,
          name: "UNKNOWN_TOOL",
          message: err.message,
          category: "UNKNOWN_TOOL",
        },
      };
    }
    if (err instanceof OutputSchemaViolationError) {
      return {
        auditOutcome: "TOOL_EXECUTION_FAILED",
        errorCode: err.code,
        outcome: {
          kind: "result",
          value: toolError(
            err.code,
            err.message,
            { violations: err.violations, truncated: err.truncated },
            meta,
          ),
        },
        log: { level: "error", code: err.code },
      };
    }
    if (err instanceof EngineError || err instanceof ClientCapabilityError) {
      return {
        auditOutcome: "TOOL_EXECUTION_FAILED",
        errorCode: err.code,
        outcome: { kind: "result", value: toolError(err.code, err.message, {}, meta) },
        log: { level: "error", code: err.code },
      };
    }
    if (err instanceof Error && typeof coded === "string" && coded !== "") {
      return {
        auditOutcome: "TOOL_EXECUTION_FAILED",
        errorCode: coded,
        outcome: { kind: "result", value: toolError(coded, err.message, {}, meta) },
        log: { level: "error", code: coded },
      };
    }
    const message = err instanceof Error ? err.message : "internal error";
    return {
      auditOutcome: "TOOL_EXECUTION_FAILED",
      errorCode: "INTERNAL_ERROR",
      outcome: {
        kind: "error",
        code: -32603,
        name: "INTERNAL_ERROR",
        message,
        category: "TOOL_EXECUTION_FAILED",
      },
      log: { level: "error", code: "INTERNAL_ERROR" },
    };
  }

  /** Emit the structured failure log for a mapped tool error, when it has one. */
  private logToolFailure(
    toolName: string,
    mapped: ReturnType<McpServer["mapToolError"]>,
    meta?: Record<string, unknown>,
  ): void {
    if (mapped.log === undefined) return;
    this.notifications.notifyLog(
      mapped.log.level,
      "tools/call",
      { event: "tool_execution_failed", tool: toolName, code: mapped.log.code },
      meta,
    );
  }

  /** Render a mapped failure outcome as this request's response line. */
  private failureResponse(id: JsonRpcId, outcome: TaskOutcome): string {
    if (outcome.kind === "result") return result(id, outcome.value);
    return rpcError(id, outcome.code, outcome.name, outcome.message, {
      ...(outcome.category !== undefined
        ? { category: outcome.category as ToolErrorCategory }
        : {}),
    });
  }

  /**
   * Settle a task whose handler produced a value. Expiry is
   * enforced first, so a result landing past the ttl is discarded
   * (and counted) instead of resurrecting the task; a result
   * landing after cancellation is discarded the same way.
   */
  private settleTaskSuccess(
    taskId: string,
    toolName: string,
    isBuiltIn: boolean,
    progressToken: ProgressToken | undefined,
    value: unknown,
    meta?: Record<string, unknown>,
  ): void {
    try {
      this.assertOutputConforms(toolName, value);
    } catch (err) {
      this.settleTaskFailure(taskId, toolName, err, meta);
      return;
    }
    this.sweepExpiredTasks();
    const settled = this.taskRegistry.settle(taskId, "completed", {
      kind: "result",
      value: toolSuccess(value, meta),
    });
    if (settled === undefined) return; // cancelled/expired: discarded + counted
    if (progressToken !== undefined && isBuiltIn) {
      this.notifications.notifyProgress(
        progressToken,
        { progress: 2, total: 2, message: `completed ${toolName}` },
        meta,
      );
    }
    this.notifications.notifyTaskStatus(settled);
    this.finalizeTaskRuntime(taskId, "SUCCESS");
  }

  /** Settle a task whose handler threw; the failure outcome is stored for replay. */
  private settleTaskFailure(
    taskId: string,
    toolName: string,
    err: unknown,
    meta?: Record<string, unknown>,
  ): void {
    this.sweepExpiredTasks();
    const mapped = this.mapToolError(err, toolName, meta);
    const message = err instanceof Error ? err.message : "internal error";
    const settled = this.taskRegistry.settle(taskId, "failed", mapped.outcome, message);
    if (settled === undefined) return; // cancelled/expired: discarded + counted
    this.logToolFailure(toolName, mapped, meta);
    this.notifications.notifyTaskStatus(settled);
    this.finalizeTaskRuntime(taskId, mapped.auditOutcome, mapped.errorCode);
  }

  /** Render a SERVER_OVERLOADED admission refusal (audited RATE_LIMITED). */
  private overloadedResponse(
    id: JsonRpcId,
    toolName: string,
    limit: string,
    retryAfterMs: number,
    finish: (response: string, outcome: ToolCallOutcome, errorCode?: string) => string,
  ): string {
    return finish(
      rpcError(
        id,
        SERVER_OVERLOADED_CODE,
        SERVER_OVERLOADED,
        `server overloaded: no execution slot for ${toolName} (${limit} cap saturated); retry after ${retryAfterMs}ms`,
        { category: "RATE_LIMITED", retryAfterMs, limit },
      ),
      "RATE_LIMITED",
      SERVER_OVERLOADED,
    );
  }

  private callTool(id: JsonRpcId, params: unknown, authContext?: RequestAuthContext): string {
    const toolName =
      isRecord(params) && typeof params.name === "string" ? params.name : "(missing)";
    const trace = this.tracePropagation(params);
    const { keyFingerprint, finish, noteAuth, noteIdempotency, callerScope } =
      this.beginAudited(
        params,
        "TOOL_CALL",
        toolName,
        isRecord(params) ? (params.arguments ?? null) : null,
        trace.audit,
      );

    if (!isRecord(params) || typeof params.name !== "string") {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "tools/call requires params.name", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    // The tool's declared scopes gate the bearer token before
    // anything runs; an unknown tool requires none, so a genuine
    // token still reaches the UNKNOWN_TOOL verdict below.
    const requiredScopes =
      this.tools.find((tool) => tool.name === params.name)?.requiredScopes ?? [];
    // A keyed call authenticates first and consults the idempotency
    // store before spending rate-limit quota: a replay, a reuse
    // refusal, and an in-flight refusal execute nothing, so they
    // must not consume the execution budget (and a replay must not
    // be rate-limited away from its recorded result). An unkeyed
    // call keeps the original auth-then-rate-limit order.
    const keyed = hasIdempotencyKey(params);
    let bucketKey: string | undefined;
    if (keyed) {
      const authenticated = this.authenticate(id, params, keyFingerprint, finish, {
        context: authContext,
        requiredScopes,
        noteAuth,
      });
      if ("blocked" in authenticated) return authenticated.blocked;
      bucketKey = authenticated.bucketKey;
    } else {
      const blocked = this.authAndRateLimit(id, params, keyFingerprint, finish, {
        context: authContext,
        requiredScopes,
        noteAuth,
      });
      if (blocked !== null) return blocked;
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(args)) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "params.arguments must be an object", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const progress = parseProgressToken(params);
    if ("error" in progress) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", progress.error, {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const augmentation = parseTaskAugmentation(params);
    if ("error" in augmentation) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", augmentation.error, {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    const idempotency = parseIdempotencyKey(params);
    if ("error" in idempotency) {
      // A malformed key is named, never silently ignored: running
      // the call would execute work the client believed was
      // deduplicated.
      noteIdempotency({ idempotencyStatus: "released" });
      return finish(
        rpcError(id, -32602, INVALID_IDEMPOTENCY_KEY, idempotency.error, {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        INVALID_IDEMPOTENCY_KEY,
      );
    }
    const progressToken = progress.token;
    const isBuiltIn = TOOLS.some((tool) => tool.name === params.name);
    const definition = this.tools.find((tool) => tool.name === params.name);
    const taskSupport: TaskSupport = definition?.execution?.taskSupport ?? "forbidden";

    // Declaration verdicts come before any idempotency reservation,
    // so a refused call never records or poisons a key.
    if (definition === undefined) {
      return finish(
        rpcError(id, -32002, "UNKNOWN_TOOL", `unknown tool: ${params.name}`, {
          category: "UNKNOWN_TOOL",
        }),
        "UNKNOWN_TOOL",
        "UNKNOWN_TOOL",
      );
    }
    if (augmentation.task !== undefined && taskSupport === "forbidden") {
      return finish(
        rpcError(
          id,
          -32602,
          "TASK_NOT_SUPPORTED",
          `tool ${params.name} does not support task-augmented execution (execution.taskSupport is forbidden)`,
          { category: "INVALID_ARGUMENTS" },
        ),
        "INVALID_ARGUMENTS",
        "TASK_NOT_SUPPORTED",
      );
    }
    if (augmentation.task === undefined && taskSupport === "required") {
      return finish(
        rpcError(
          id,
          -32602,
          "TASK_REQUIRED",
          `tool ${params.name} requires task-augmented execution (params.task)`,
          { category: "INVALID_ARGUMENTS" },
        ),
        "INVALID_ARGUMENTS",
        "TASK_REQUIRED",
      );
    }

    // Idempotency verdict. The key is scoped to the authenticated
    // caller and the tool; the request fingerprint covers the tool,
    // the arguments, and the execution shape (synchronous vs
    // task-augmented — the requested task ttl is not part of the
    // operation, the original handle's ttl stands on replay).
    // Progress tokens and trace context are per-attempt metadata
    // and never make a retry a different operation.
    const idempotencyKey = idempotency.key;
    const idempotencyScope =
      idempotencyKey !== undefined ? `${callerScope()}\u0000${params.name}` : undefined;
    let reservationId: number | undefined;
    const resultMeta = (replayed: boolean): Record<string, unknown> | undefined => {
      if (idempotencyKey === undefined) return trace.meta;
      return {
        ...(trace.meta ?? {}),
        idempotencyKeyFingerprint: fingerprintIdempotencyKey(idempotencyKey),
        idempotencyReplayed: replayed,
      };
    };
    if (idempotencyKey !== undefined && idempotencyScope !== undefined) {
      noteIdempotency({
        idempotencyKeyFingerprint: fingerprintIdempotencyKey(idempotencyKey),
      });
      const decision = this.idempotencyStore.begin(
        idempotencyScope,
        idempotencyKey,
        hashArguments({
          tool: params.name,
          arguments: args,
          taskAugmented: augmentation.task !== undefined,
        }),
      );
      if (decision.kind === "replay") {
        noteIdempotency({ idempotencyStatus: "replayed" });
        if (progressToken !== undefined && isBuiltIn) {
          this.notifications.notifyProgress(
            progressToken,
            { progress: 2, total: 2, message: `completed ${params.name} (idempotent replay)` },
            trace.meta,
          );
        }
        if (progressToken !== undefined) this.notifications.finishProgress(progressToken);
        if (decision.taskId !== undefined) {
          // The recorded result is the task handle: replay the same
          // task id, with its current status when it is still
          // retained, so the client keeps polling the one task.
          this.sweepExpiredTasks();
          const current = this.taskRegistry.get(decision.taskId);
          const task =
            current !== undefined && current !== "expired" ? current : decision.payload;
          return finish(result(id, { task, _meta: resultMeta(true) }), "SUCCESS");
        }
        return finish(result(id, toolSuccess(decision.payload, resultMeta(true))), "SUCCESS");
      }
      if (decision.kind === "reuse") {
        noteIdempotency({ idempotencyStatus: "reuse_rejected" });
        return finish(
          rpcError(
            id,
            IDEMPOTENCY_KEY_REUSE_CODE,
            IDEMPOTENCY_KEY_REUSE,
            `idempotency key was already used for a different ${params.name} call; mint a new key for a new operation`,
            { category: "TOOL_EXECUTION_FAILED" },
          ),
          "TOOL_EXECUTION_FAILED",
          IDEMPOTENCY_KEY_REUSE,
        );
      }
      if (decision.kind === "in_flight") {
        noteIdempotency({ idempotencyStatus: "in_flight_rejected" });
        return finish(
          rpcError(
            id,
            IDEMPOTENCY_IN_FLIGHT_CODE,
            IDEMPOTENCY_IN_FLIGHT,
            `a ${params.name} call with this idempotency key is still executing; retry after it settles`,
            { category: "TOOL_EXECUTION_FAILED" },
          ),
          "TOOL_EXECUTION_FAILED",
          IDEMPOTENCY_IN_FLIGHT,
        );
      }
      if (decision.kind === "store_full") {
        noteIdempotency({ idempotencyStatus: "store_full_rejected" });
        return finish(
          rpcError(
            id,
            IDEMPOTENCY_STORE_FULL_CODE,
            IDEMPOTENCY_STORE_FULL,
            "idempotency store is full of in-flight keys; retry after an in-flight call settles",
            { category: "TOOL_EXECUTION_FAILED" },
          ),
          "TOOL_EXECUTION_FAILED",
          IDEMPOTENCY_STORE_FULL,
        );
      }
      reservationId = decision.reservationId;
      noteIdempotency({
        ...(decision.expiredPrior ? { idempotencyExpiredPrior: true } : {}),
        ...(decision.evicted > 0 ? { idempotencyEvicted: decision.evicted } : {}),
      });
      // Only an executing keyed call spends rate-limit quota. A
      // rate-limited attempt releases its reservation, so the same
      // key may execute once quota refills. The audit status is
      // noted before the check (its finish appends the record) and
      // overwritten by the execution outcome when quota passes.
      noteIdempotency({ idempotencyStatus: "released" });
      const rateBlocked = this.rateLimitBlocked(id, bucketKey as string, finish);
      if (rateBlocked !== null) {
        this.idempotencyStore.release(idempotencyScope, idempotencyKey, reservationId);
        return rateBlocked;
      }
    }
    const releaseReservation = (): void => {
      if (
        idempotencyKey !== undefined &&
        idempotencyScope !== undefined &&
        reservationId !== undefined
      ) {
        this.idempotencyStore.release(idempotencyScope, idempotencyKey, reservationId);
        noteIdempotency({ idempotencyStatus: "released" });
      }
    };

    if (augmentation.task !== undefined) {
      // Queue admission precedes registry creation (pinned order):
      // a saturated server refuses by name with no handle issued and
      // the idempotency reservation released, while an admitted or
      // queued call gets its handle immediately and the handler
      // starts only when a slot is granted.
      const controller = new AbortController();
      const admission = this.backpressure?.admit(params.name, callerScope(), {
        signal: controller.signal,
      });
      if (admission?.kind === "rejected") {
        releaseReservation();
        return this.overloadedResponse(
          id,
          params.name,
          admission.limit,
          admission.retryAfterMs,
          finish,
        );
      }
      const abandonAdmission = (): void => {
        if (admission?.kind === "acquired") admission.lease.release();
        if (admission?.kind === "queued") {
          admission.lease.catch(() => {});
          controller.abort();
        }
      };
      this.sweepExpiredTasks();
      let task: McpTask;
      try {
        task = this.taskRegistry.create(params.name, augmentation.task.ttl);
      } catch (err) {
        abandonAdmission();
        if (err instanceof TaskRegistryFullError) {
          releaseReservation();
          return finish(
            rpcError(id, TASK_REGISTRY_FULL_CODE, err.code, err.message, {
              category: "TOOL_EXECUTION_FAILED",
            }),
            "TOOL_EXECUTION_FAILED",
            err.code,
          );
        }
        releaseReservation();
        throw err;
      }
      // Bind the key to the issued handle before the handler runs:
      // a retry from here on replays this task id instead of
      // starting a second task, whatever the handler's outcome.
      if (
        idempotencyKey !== undefined &&
        idempotencyScope !== undefined &&
        reservationId !== undefined
      ) {
        this.idempotencyStore.complete(
          idempotencyScope,
          idempotencyKey,
          reservationId,
          task,
          task.taskId,
        );
        noteIdempotency({ idempotencyStatus: "executed" });
      }
      const meta = resultMeta(false);
      this.taskRuntimes.set(task.taskId, {
        controller,
        finish,
        ...(progressToken !== undefined ? { progressToken } : {}),
        ...(meta !== undefined ? { traceMeta: meta } : {}),
        finalized: false,
      });
      const context = this.toolContext(
        id,
        toolName,
        progressToken,
        controller,
        trace,
        idempotencyKey,
      );
      // Built-in tools report executing/completed stages on a 0..2
      // scale; for a task the completed stage lands at settle time,
      // and the progress token stays live for the task's whole life.
      if (progressToken !== undefined && isBuiltIn) {
        this.notifications.notifyProgress(
          progressToken,
          { progress: 1, total: 2, message: `executing ${params.name}` },
          trace.meta,
        );
      }
      const name = params.name;
      void (async (): Promise<unknown> => {
        // A queued call holds its handle but not a slot: the
        // handler runs only after promotion, a wait timeout or a
        // cancellation rejects here and the handler never runs, and
        // the slot is released exactly when execution settles.
        let lease: BackpressureLease | undefined;
        if (admission?.kind === "queued") lease = await admission.lease;
        else if (admission?.kind === "acquired") lease = admission.lease;
        try {
          return await this.runTool(name, args, context, true);
        } finally {
          lease?.release();
        }
      })()
        .then(
          (value) =>
            this.settleTaskSuccess(task.taskId, name, isBuiltIn, progressToken, value, meta),
          (err: unknown) => this.settleTaskFailure(task.taskId, name, err, meta),
        );
      // The audit record is appended when the task settles, is
      // cancelled, or expires — not here, where the outcome is
      // not yet known.
      return result(id, {
        task,
        ...(meta !== undefined ? { _meta: meta } : {}),
      });
    }

    // Synchronous calls cannot block on the queue: a free slot or a
    // named fail-fast refusal, never an unbounded wait.
    const syncAdmission = this.backpressure?.admit(params.name, callerScope(), {
      wait: false,
    });
    if (syncAdmission?.kind === "rejected") {
      releaseReservation();
      return this.overloadedResponse(
        id,
        params.name,
        syncAdmission.limit,
        syncAdmission.retryAfterMs,
        finish,
      );
    }
    const syncLease =
      syncAdmission?.kind === "acquired" ? syncAdmission.lease : undefined;
    const controller = new AbortController();
    const abortKey = id !== null ? `${typeof id}:${String(id)}` : undefined;
    if (abortKey !== undefined) this.requestAbortControllers.set(abortKey, controller);
    const context = this.toolContext(
      id,
      toolName,
      progressToken,
      controller,
      trace,
      idempotencyKey,
    );
    // Built-in tools report executing/completed stages on a 0..2
    // scale (0 is the elicitation wait in handleLineAsync, when it
    // happens). Custom handlers own their scale through the call
    // context, so the server sends no stages for them.
    if (progressToken !== undefined && isBuiltIn) {
      this.notifications.notifyProgress(
        progressToken,
        { progress: 1, total: 2, message: `executing ${params.name}` },
        trace.meta,
      );
    }
    try {
      const value = this.runTool(params.name, args, context, false);
      this.assertOutputConforms(params.name, value);
      // Record before responding: the recorded snapshot is exactly
      // what this response carries, and a retry after a lost
      // response replays it instead of re-executing.
      if (
        idempotencyKey !== undefined &&
        idempotencyScope !== undefined &&
        reservationId !== undefined
      ) {
        this.idempotencyStore.complete(
          idempotencyScope,
          idempotencyKey,
          reservationId,
          value,
        );
        noteIdempotency({ idempotencyStatus: "executed" });
      }
      if (progressToken !== undefined && isBuiltIn) {
        this.notifications.notifyProgress(
          progressToken,
          { progress: 2, total: 2, message: `completed ${params.name}` },
          trace.meta,
        );
      }
      return finish(result(id, toolSuccess(value, resultMeta(false))), "SUCCESS");
    } catch (err) {
      // Only success is recorded: a failed attempt releases its key
      // so a corrected or later retry may execute.
      releaseReservation();
      const mapped = this.mapToolError(err, toolName, resultMeta(false));
      this.logToolFailure(toolName, mapped, trace.meta);
      return finish(this.failureResponse(id, mapped.outcome), mapped.auditOutcome, mapped.errorCode);
    } finally {
      syncLease?.release();
      if (abortKey !== undefined) this.requestAbortControllers.delete(abortKey);
      if (progressToken !== undefined) this.notifications.finishProgress(progressToken);
    }
  }
}
