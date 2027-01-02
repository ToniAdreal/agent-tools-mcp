#!/usr/bin/env node
/**
 * stdio entry point: newline-delimited JSON-RPC on stdin/stdout.
 * The API key comes from `--api-key <key>` or the AGENT_TOOLS_API_KEY
 * environment variable. Without a key the server still answers
 * initialize/tools/list, but every tools/call is rejected.
 *
 * The channel is bidirectional: server-initiated requests
 * (`elicitation/create`, `roots/list`, `sampling/createMessage`)
 * go out on stdout with
 * `srv-<n>` ids, server-initiated notifications
 * (`notifications/resources/updated`, list-changed, progress, log
 * messages, task status) go out as
 * method lines without an `id`, and incoming lines that are
 * responses to server requests (an `id` plus `result`/`error`, no
 * `method`) resolve the pending request instead of being
 * dispatched as calls.
 */
import { createInterface } from "node:readline";
import { McpServer } from "./server.js";

export {
  COMPLETION_MAX_VALUES,
  IDEMPOTENCY_IN_FLIGHT_CODE,
  IDEMPOTENCY_KEY_REUSE_CODE,
  IDEMPOTENCY_STORE_FULL_CODE,
  INSUFFICIENT_SCOPE_CODE,
  QUEUE_WAIT_TIMEOUT_CODE,
  SERVER_OVERLOADED_CODE,
  LOGGING_UNAVAILABLE_CODE,
  TASK_CANCELLED_CODE,
  TASK_EXPIRED_CODE,
  TASK_NOT_FOUND_CODE,
  TASK_NOT_READY_CODE,
  TASK_REGISTRY_FULL_CODE,
  McpServer,
  TOOLS,
  PROTOCOL_VERSION,
  RESOURCE_NOT_FOUND_CODE,
  SERVER_INFO,
  SUBSCRIPTIONS_UNAVAILABLE_CODE,
  WORKSPACE_READ_MAX_BYTES,
  verifyApiKey,
} from "./server.js";
export type {
  CustomPromptRenderer,
  CustomToolHandler,
  RequestAuthContext,
  ToolCallContext,
  ToolDefinition,
} from "./server.js";
export {
  OAUTH_SCOPE_PATTERN,
  OAuthConfigError,
  OAuthResourceServer,
  validateScopes,
} from "./oauth.js";
export type {
  OAuthDecision,
  OAuthErrorCode,
  OAuthResourceServerOptions,
  OAuthTokenClaims,
  ProtectedResourceMetadata,
} from "./oauth.js";
export {
  CANCELLATION_REASON_MAX_LENGTH,
  PROGRESS_MESSAGE_MAX_LENGTH,
  ProgressValidationError,
  RequestTracker,
  parseCancelledParams,
  parseProgressToken,
  validateProgressUpdate,
} from "./progress.js";
export type {
  CancellationStats,
  ProgressToken,
  ProgressUpdate,
} from "./progress.js";
export {
  DEFAULT_LOG_LEVEL,
  LOG_DATA_MAX_CHARS,
  LOG_LEVELS,
  LOGGER_NAME_MAX_LENGTH,
  LogValidationError,
  isLogLevel,
  logSeverity,
  parseSetLevelParams,
  validateLogMessage,
} from "./logging.js";
export type { LogLevel } from "./logging.js";
export {
  DEFAULT_MAX_TASKS,
  DEFAULT_TASK_POLL_INTERVAL_MS,
  DEFAULT_TASK_TTL_MS,
  MAX_TASK_TTL_MS,
  TaskRegistry,
  TaskRegistryFullError,
  parseTaskAugmentation,
  parseTaskIdParams,
} from "./tasks.js";
export type {
  McpTask,
  McpTaskStatus,
  TaskOutcome,
  TaskRegistryOptions,
  TaskStats,
  TaskSupport,
} from "./tasks.js";
export {
  OUTPUT_SCHEMA_MAX_DEPTH,
  OUTPUT_SCHEMA_MAX_NODES,
  OUTPUT_SCHEMA_MAX_VIOLATIONS,
  OUTPUT_VALUE_MAX_DEPTH,
  OutputSchemaError,
  OutputSchemaViolationError,
  validateOutputSchema,
  validateStructuredContent,
} from "./output-schema.js";
export type {
  OutputSchema,
  OutputSchemaViolation,
  OutputValidationResult,
} from "./output-schema.js";
export { NotificationHub } from "./notifications.js";
export type {
  ListChangedSurface,
  NotificationHubOptions,
  NotificationSink,
  NotificationStats,
  ServerNotification,
  ServerNotificationMethod,
} from "./notifications.js";
export {
  DEFAULT_EVENT_STORE_CAPACITY,
  MAX_EVENT_STORE_CAPACITY,
  EventGapError,
  EventStoreConfigError,
  InvalidLastEventIdError,
  SessionEventStore,
  parseLastEventId,
  redactEventParams,
} from "./event-store.js";
export type {
  EventStoreOptions,
  EventStoreStats,
  StoredServerEvent,
} from "./event-store.js";
export {
  ClientCapabilityError,
  NO_CLIENT_CAPABILITIES,
  elicitationSchemaHash,
  parseClientCapabilities,
  parseRootsResult,
  resolveWithinRoots,
  samplingRequestHash,
  SAMPLING_MAX_MESSAGES,
  SAMPLING_MAX_TEXT_CHARS,
  SAMPLING_MAX_TOKENS,
  validateSamplingRequest,
  validateSamplingResult,
  validateElicitationResult,
  validateElicitationSchema,
} from "./client.js";
export type {
  ClientCapabilities,
  ElicitationAction,
  ElicitationPropertySchema,
  ElicitationResult,
  ElicitationSchema,
  ModelPreferences,
  SamplingMessage,
  SamplingRequest,
  SamplingResult,
  SamplingTextContent,
  WorkspaceRoot,
} from "./client.js";
export {
  DEFAULT_MAX_PAGE_SIZE,
  InvalidCursorError,
  decodeCursor,
  encodeCursor,
  listFingerprint,
  paginate,
} from "./pagination.js";
export type { Page } from "./pagination.js";
export {
  AUDIT_RECENT_DEFAULT_LIMIT,
  AUDIT_RECENT_MAX_LIMIT,
  DISPUTE_FOCUS_COMPLETIONS,
  PROMPTS,
  PROMPT_ARGUMENT_MAX_LENGTH,
  RESOURCE_MIME_TYPE,
  RESOURCE_TEMPLATES,
  PromptArgumentError,
  ResourceUriError,
  findPrompt,
  listResources,
  parseResourceUri,
  promptArgumentCandidates,
  renderAcceptanceChecklist,
  renderDisputeBrief,
  renderPrompt,
  resourceTemplateCandidates,
  templateVariables,
  validatePromptArguments,
} from "./surface.js";
export type {
  ParsedResourceUri,
  PromptArgumentDefinition,
  PromptDefinition,
  ResourceDefinition,
  ResourceTemplateDefinition,
} from "./surface.js";
export type { McpServerOptions } from "./server.js";
export {
  TOOL_ANNOTATION_TITLE_MAX_LENGTH,
  ToolAnnotationError,
  authorizeToolCall,
  compareToolAnnotations,
  evaluateToolPolicy,
  resolveToolAnnotations,
  validateToolAnnotations,
} from "./tool-policy.js";
export type {
  AnnotatedTool,
  ResolvedToolAnnotations,
  ToolAnnotationDrift,
  ToolAnnotationDriftKind,
  ToolAnnotations,
  ToolApprovalCallback,
  ToolApprovalRequest,
  ToolAuthorization,
  ToolPolicyDecision,
  ToolPolicyDecisionKind,
  ToolPolicyOptions,
} from "./tool-policy.js";
export {
  AuditLog,
  TokenBucketRateLimiter,
  TOOL_ERROR_TAXONOMY,
  canonicalJson,
  fingerprintApiKey,
  hashArguments,
} from "./audit.js";
export type {
  AuditAction,
  AuditLogOptions,
  RateLimitDecision,
  RateLimitOptions,
  ToolCallAuditRecord,
  ToolCallOutcome,
  ToolErrorCategory,
  ToolErrorMapping,
} from "./audit.js";
export {
  INVALID_TRACE_CONTEXT,
  TRACESTATE_MAX_LENGTH,
  TRACESTATE_MAX_MEMBERS,
  childTraceContext,
  extractTraceContext,
  formatTraceparent,
  generateSpanId,
  parseTraceparent,
  parseTracestate,
  traceMeta,
} from "./trace-context.js";
export type { ChildTraceContext, TraceContext, TraceExtraction } from "./trace-context.js";
export {
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_MAX_IDEMPOTENCY_KEYS,
  IDEMPOTENCY_IN_FLIGHT,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_REUSE,
  IDEMPOTENCY_STORE_FULL,
  INVALID_IDEMPOTENCY_KEY,
  IdempotencyStore,
  MAX_IDEMPOTENCY_KEYS,
  MAX_IDEMPOTENCY_TTL_MS,
  fingerprintIdempotencyKey,
  hasIdempotencyKey,
  parseIdempotencyKey,
} from "./idempotency.js";
export type {
  IdempotencyDecision,
  IdempotencyStats,
  IdempotencyStoreOptions,
} from "./idempotency.js";
export {
  DEFAULT_LATENCY_BUCKETS_MS,
  DEFAULT_METRICS_MAX_SERIES,
  METRICS_OVERFLOW_TOOL,
  MetricsError,
  MetricsRegistry,
} from "./metrics.js";
export type {
  CallKind,
  MetricsErrorCode,
  MetricsObservation,
  MetricsOptions,
  MetricsSnapshot,
  ToolMetricsSnapshot,
} from "./metrics.js";
export {
  BoundedInboundQueue,
  BackpressureError,
  DEFAULT_MAX_IN_FLIGHT,
  DEFAULT_MAX_IN_FLIGHT_PER_PRINCIPAL,
  DEFAULT_MAX_IN_FLIGHT_PER_TOOL,
  DEFAULT_MAX_QUEUE_LENGTH,
  DEFAULT_QUEUE_WAIT_TIMEOUT_MS,
  DEFAULT_RETRY_AFTER_MS,
  QUEUE_WAIT_CANCELLED,
  QUEUE_WAIT_TIMEOUT,
  SERVER_OVERLOADED,
} from "./backpressure.js";
export type {
  Admission,
  BackpressureErrorCode,
  BackpressureLease,
  BackpressureOptions,
  BackpressureStats,
  OverloadLimit,
} from "./backpressure.js";
export { AgentToolsEngine, EngineError, TASK_EVENTS, allowedEventsForState } from "./engine.js";
export type { Task, TaskState, TaskEvent, EscrowQuote, SettlementStatus } from "./engine.js";

function apiKeyFromArgs(argv: string[]): string | undefined {
  const i = argv.indexOf("--api-key");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  return process.env.AGENT_TOOLS_API_KEY;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  const apiKey = apiKeyFromArgs(process.argv.slice(2));
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  let nextServerRequestId = 1;
  const clientRequest = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = `srv-${nextServerRequestId}`;
      nextServerRequestId += 1;
      pending.set(id, { resolve, reject });
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const server = new McpServer({
    ...(apiKey !== undefined ? { apiKey } : {}),
    clientRequest,
    clientNotification: (notification) => {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: notification.method, params: notification.params })}\n`,
      );
    },
  });
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    // A response to a server-initiated request: id + result/error, no method.
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof parsed.id === "string" &&
        parsed.method === undefined &&
        ("result" in parsed || "error" in parsed)
      ) {
        const waiter = pending.get(parsed.id);
        if (waiter !== undefined) {
          pending.delete(parsed.id);
          if ("error" in parsed) {
            const error = parsed.error as { message?: unknown } | undefined;
            waiter.reject(
              new Error(
                typeof error?.message === "string" ? error.message : "client request failed",
              ),
            );
          } else {
            waiter.resolve(parsed.result);
          }
          return;
        }
      }
    } catch {
      // Not JSON: fall through, handleLineAsync reports PARSE_ERROR.
    }
    void server.handleLineAsync(line).then((response) => {
      if (response !== null) process.stdout.write(`${response}\n`);
    });
  });
}
