/**
 * Tool-call audit log, per-key rate limiting, and the structured error
 * taxonomy for agent-facing tools.
 *
 * Every `tools/call` attempt produces one audit record: when it happened,
 * which key made it (a SHA-256 fingerprint, never the plaintext key), the
 * tool name, a hash of the canonicalized arguments (never the argument
 * values themselves), the classified outcome, and how long it took.
 * Records live in a bounded in-process ring so the log cannot grow without
 * limit; this is observability for a single process, not a persistent
 * SIEM — export NDJSON and ship it elsewhere if you need retention.
 *
 * Rate limiting is a token bucket per key fingerprint, checked after
 * authentication and before the tool runs, so an over-limit call is
 * rejected with a named error and never executes.
 */

import { createHash } from "node:crypto";

/** The five ways a tool call can fail, as seen by the calling agent. */
export type ToolErrorCategory =
  | "AUTH_FAILED"
  | "UNKNOWN_TOOL"
  | "INVALID_ARGUMENTS"
  | "TOOL_EXECUTION_FAILED"
  | "RATE_LIMITED";

export type ToolCallOutcome = "SUCCESS" | ToolErrorCategory;

/**
 * Which protocol surface produced an audit record. Tool calls, resource
 * reads (including `resources/list`, `resources/subscribe`, and
 * `resources/unsubscribe`), and prompt gets share one ring
 * and one outcome taxonomy; the action says which surface was used.
 * `completion/complete` reuses the action of the surface it completes
 * for (`PROMPT_GET` for prompt refs, `RESOURCE_READ` for resource
 * refs), labeled `completion:prompt:<name>` /
 * `completion:resource:<uriTemplate>`. Server-initiated client
 * requests audit as `ELICITATION` (labeled
 * `elicitation:create:<accept|decline|cancel|error>`, argsHash is the
 * requested-schema hash — user input is never recorded) and
 * `ROOTS_LIST` (labeled `roots/list`, argsHash covers the root URIs),
 * and `SAMPLING` (labeled `sampling:createMessage:<model|error>`,
 * and `MCP_TASK` for the long-running-task surface (`tasks/get`,
 * `tasks/result`, `tasks/cancel`, `tasks/list`, labeled by method;
 * the task id is covered by the argument hash, never stored),
 * argsHash is the request hash — prompt and completion text are
 * never recorded).
 */
export type AuditAction =
  | "TOOL_CALL"
  | "RESOURCE_READ"
  | "PROMPT_GET"
  | "ELICITATION"
  | "ROOTS_LIST"
  | "SAMPLING"
  | "MCP_TASK";

export interface ToolErrorMapping {
  /** JSON-RPC error code, or null when delivered as an MCP tool result. */
  jsonRpcCode: number | null;
  /** Named code carried in `error.data.code` (or the tool error body). */
  wireCode: string;
  /** How the failure reaches the client. */
  delivery: "json-rpc-error" | "tool-result";
}

/**
 * Category → wire mapping. `TOOL_EXECUTION_FAILED` follows MCP convention:
 * domain failures (illegal transition, unknown id, invalid amount) return
 * a normal result with `isError: true`, and the domain code
 * (`INVALID_TRANSITION`, `NOT_FOUND`, `VALIDATION`) is preserved inside
 * `structuredContent.error.code` alongside `category`.
 */
export const TOOL_ERROR_TAXONOMY: Record<ToolErrorCategory, ToolErrorMapping> = {
  AUTH_FAILED: { jsonRpcCode: -32001, wireCode: "UNAUTHORIZED", delivery: "json-rpc-error" },
  UNKNOWN_TOOL: { jsonRpcCode: -32002, wireCode: "UNKNOWN_TOOL", delivery: "json-rpc-error" },
  INVALID_ARGUMENTS: { jsonRpcCode: -32602, wireCode: "INVALID_PARAMS", delivery: "json-rpc-error" },
  TOOL_EXECUTION_FAILED: { jsonRpcCode: null, wireCode: "TOOL_EXECUTION_FAILED", delivery: "tool-result" },
  RATE_LIMITED: { jsonRpcCode: -32003, wireCode: "RATE_LIMITED", delivery: "json-rpc-error" },
};

export interface ToolCallAuditRecord {
  /** Monotonic sequence number, starting at 1; survives ring eviction. */
  seq: number;
  /** Protocol surface that produced the record. */
  action: AuditAction;
  /** ISO-8601 timestamp of the call. */
  at: string;
  /** `sha256:<first 16 hex>` of the presented key, or "none". Never the key. */
  keyFingerprint: string;
  /**
   * Target label as requested: the tool name for TOOL_CALL, the prompt
   * name for PROMPT_GET, and `resources/list` or `resource:<scheme>`
   * for RESOURCE_READ ("(missing)" when the request carried none).
   * Resource ids and argument values are never stored; they are
   * covered by `argsHash` instead.
   */
  tool: string;
  /** `sha256:<hex>` of the canonical JSON arguments. Never the values. */
  argsHash: string;
  outcome: ToolCallOutcome;
  /** How the caller authenticated, when the surface checked auth. */
  authMethod?: "api-key" | "oauth-bearer";
  /**
   * OAuth principal (`sub`) for bearer-authenticated attempts. The
   * token itself is never recorded, in any form.
   */
  principal?: string;
  /** Scopes granted to the bearer token, when it was genuine. */
  scopes?: string[];
  /**
   * Per-tool scope verdict for bearer calls: `granted` when the
   * token carried every required scope, `insufficient` when it did
   * not and the tool never ran.
   */
  scopeDecision?: "granted" | "insufficient";
  /**
   * W3C trace id of the caller's trace, when the call carried a
   * valid `params._meta.traceparent`. Links this record into the
   * caller's distributed trace; absent on untraced calls.
   */
  traceId?: string;
  /** This server's child span id for the call (see trace-context.ts). */
  spanId?: string;
  /** The caller's span id the child hangs under. */
  parentSpanId?: string;
  /**
   * The caller's sampled flag. `false` still audits — the flag
   * marks the trace, it does not switch this log off.
   */
  sampled?: boolean;
  /**
   * `INVALID_TRACE_CONTEXT` when the caller sent a malformed trace
   * context: the request still ran (W3C ignore-invalid), and the
   * break is named here instead of dropped silently.
   */
  traceContextError?: string;
  /** True when the caller's tracestate was truncated to W3C ceilings. */
  tracestateTruncated?: boolean;
  /**
   * `sha256:<first 16 hex>` of the call's idempotency key, when it
   * carried one (`params._meta.idempotencyKey`). The key itself is
   * never recorded.
   */
  idempotencyKeyFingerprint?: string;
  /**
   * What the idempotency layer did with this call: `executed` (first
   * attempt, result recorded), `replayed` (recorded result returned,
   * tool not re-run), `reuse_rejected` / `in_flight_rejected` /
   * `store_full_rejected` (refused by name), or `released` (attempt
   * failed or was blocked, key freed for a later retry).
   */
  idempotencyStatus?:
    | "executed"
    | "replayed"
    | "reuse_rejected"
    | "in_flight_rejected"
    | "store_full_rejected"
    | "released";
  /** True when this call replaced an expired record under its key. */
  idempotencyExpiredPrior?: boolean;
  /** Completed records evicted to admit this call's key at capacity. */
  idempotencyEvicted?: number;
  /** Wall-clock duration of the call in milliseconds (>= 0). */
  durationMs: number;
  /** Named wire/domain error code; present only on failure. */
  errorCode?: string;
}

/**
 * Fingerprint a presented API key for audit and rate-limit bucketing.
 * Returns "none" for missing/non-string keys so unauthenticated attempts
 * still bucket and audit cleanly without inventing an identity.
 */
export function fingerprintApiKey(provided: unknown): string {
  if (typeof provided !== "string" || provided === "") return "none";
  const hex = createHash("sha256").update(provided, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 16)}`;
}

/** Deterministic JSON: object keys sorted recursively, arrays in order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${parts.join(",")}}`;
}

/** Hash tool arguments for the audit record without storing their values. */
export function hashArguments(args: unknown): string {
  const hex = createHash("sha256").update(canonicalJson(args ?? null), "utf8").digest("hex");
  return `sha256:${hex}`;
}

export interface AuditLogOptions {
  /** Maximum retained records; oldest are evicted first. Default 1000. */
  capacity?: number;
}

export class AuditLog {
  readonly capacity: number;
  private records: ToolCallAuditRecord[] = [];
  private nextSeq = 1;
  private dropped = 0;

  constructor(options: AuditLogOptions = {}) {
    const capacity = options.capacity ?? 1000;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`audit capacity must be a positive integer, got ${String(capacity)}`);
    }
    this.capacity = capacity;
  }

  append(
    record: Omit<ToolCallAuditRecord, "seq" | "action"> & { action?: AuditAction },
  ): ToolCallAuditRecord {
    const stored: ToolCallAuditRecord = { action: "TOOL_CALL", ...record, seq: this.nextSeq };
    this.nextSeq += 1;
    this.records.push(stored);
    while (this.records.length > this.capacity) {
      this.records.shift();
      this.dropped += 1;
    }
    return { ...stored };
  }

  /** Defensive copies, oldest first. */
  entries(): ToolCallAuditRecord[] {
    return this.records.map((r) => ({ ...r, ...(r.scopes !== undefined ? { scopes: [...r.scopes] } : {}) }));
  }

  /** Defensive copies of the most recent `limit` records, oldest first. */
  recent(limit: number): ToolCallAuditRecord[] {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`recent limit must be a positive integer, got ${String(limit)}`);
    }
    return this.records.slice(-limit).map((r) => ({ ...r, ...(r.scopes !== undefined ? { scopes: [...r.scopes] } : {}) }));
  }

  get size(): number {
    return this.records.length;
  }

  /** Records evicted by the ring cap since construction. */
  get droppedCount(): number {
    return this.dropped;
  }

  /** One JSON object per line; empty log exports as an empty string. */
  exportNdjson(): string {
    if (this.records.length === 0) return "";
    return `${this.records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  }
}

export interface RateLimitOptions {
  /** Burst size: tokens a fresh bucket starts with. Default 60. */
  capacity?: number;
  /** Sustained refill rate in tokens per second. Default 10. */
  refillPerSecond?: number;
  /** Millisecond clock; injectable for deterministic tests. */
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Milliseconds until one token is available; 0 when allowed. */
  retryAfterMs: number;
  /** Whole tokens remaining after this decision. */
  remaining: number;
}

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

/**
 * Token bucket keyed by API-key fingerprint. Each key gets its own bucket,
 * so one noisy agent cannot starve another key's quota. Refill is lazy:
 * tokens accrue from elapsed time whenever the bucket is touched.
 */
export class TokenBucketRateLimiter {
  readonly capacity: number;
  readonly refillPerSecond: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: RateLimitOptions = {}) {
    const capacity = options.capacity ?? 60;
    const refillPerSecond = options.refillPerSecond ?? 10;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`rate limit capacity must be a positive integer, got ${String(capacity)}`);
    }
    if (typeof refillPerSecond !== "number" || !Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
      throw new Error(`rate limit refillPerSecond must be a positive finite number, got ${String(refillPerSecond)}`);
    }
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.now = options.now ?? (() => Date.now());
  }

  tryAcquire(keyFingerprint: string): RateLimitDecision {
    const nowMs = this.now();
    let bucket = this.buckets.get(keyFingerprint);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
      this.buckets.set(keyFingerprint, bucket);
    }
    const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
    bucket.tokens = Math.min(
      this.capacity,
      bucket.tokens + (elapsedMs / 1000) * this.refillPerSecond,
    );
    bucket.lastRefillMs = nowMs;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterMs: 0, remaining: Math.floor(bucket.tokens) };
    }
    const deficit = 1 - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit / this.refillPerSecond) * 1000);
    return { allowed: false, retryAfterMs, remaining: 0 };
  }

  /** Number of key fingerprints with a bucket (observability helper). */
  bucketCount(): number {
    return this.buckets.size;
  }
}
