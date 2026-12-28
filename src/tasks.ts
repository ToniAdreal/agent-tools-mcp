/**
 * MCP long-running tasks: the task-augmented execution surface.
 *
 * A client that cannot wait for a slow tool call sends
 * `params.task` (optionally `{ ttl }`) on `tools/call`; instead of
 * the tool result it immediately receives a task handle
 * (`{ task: { taskId, status: "working", createdAt, lastUpdatedAt,
 * ttl, pollInterval } }`) and the tool runs in the background. The
 * client then polls `tasks/get` for status, fetches the stored
 * outcome with `tasks/result`, abandons the work with
 * `tasks/cancel`, and enumerates handles with `tasks/list`. This
 * mirrors the MCP tasks specification's shape (task object, status
 * vocabulary, `notifications/tasks/status` on transitions, per-tool
 * `execution.taskSupport` declaration) with two documented subset
 * choices: `tasks/result` never blocks — a still-working task fails
 * closed with the named `TASK_NOT_READY` error so the caller polls
 * `tasks/get` instead of hanging a request — and there is no
 * `input_required` state, because no tool here elicits mid-task
 * (elicitation still happens before a task is created).
 *
 * Retention: `ttl` is the retention window in milliseconds from
 * creation, covering both the working period and how long the
 * finished result stays fetchable. The client may request a ttl;
 * the server clamps it to its configured maximum and reports the
 * actual value on the task object, as the specification allows.
 * Expiry is lazy and fail-closed: the first task operation at or
 * past the deadline removes the record (a still-working task is
 * cancelled through its abort signal), remembers a bounded
 * tombstone so later lookups answer `TASK_EXPIRED` instead of
 * pretending the task never existed, and discards any result the
 * handler produces afterwards. There is no background timer —
 * with an injected clock, expiry is enforced exactly when the
 * registry is touched, never by wall-clock side effects.
 *
 * Cancellation: `tasks/cancel` on a working task flips it to
 * `cancelled` immediately and aborts the handler's signal (the
 * same cooperative signal `notifications/cancelled` drives for
 * ordinary requests). A handler that ignores the signal and
 * finishes later has its result discarded and counted; the
 * cancelled status never flips back. Cancelling a terminal task
 * is idempotent and returns the task unchanged.
 *
 * Honest boundary: the registry is in-process memory. Tasks die
 * with the process, are not shared across connections, and a
 * client that disconnects and reconnects to the same process can
 * still poll by taskId (the per-call API key still guards every
 * `tasks/*` method), but a restart loses every handle and result.
 */

import { randomBytes } from "node:crypto";

/** Task lifecycle states this server reports (no `input_required`). */
export type McpTaskStatus = "working" | "completed" | "failed" | "cancelled";

/** Whether a tool may run as a long-running task (MCP `execution.taskSupport`). */
export type TaskSupport = "forbidden" | "optional" | "required";

/** Default retention window for one task, from creation (5 minutes). */
export const DEFAULT_TASK_TTL_MS = 300_000;

/** Hard ceiling a requested or configured ttl is clamped to (1 hour). */
export const MAX_TASK_TTL_MS = 3_600_000;

/** Default suggested client poll interval reported on the task object. */
export const DEFAULT_TASK_POLL_INTERVAL_MS = 1_000;

/** Default bound on retained task records (plus the same in tombstones). */
export const DEFAULT_MAX_TASKS = 1_000;

/** The wire shape of one task handle, as returned by every `tasks/*` method. */
export interface McpTask {
  taskId: string;
  status: McpTaskStatus;
  /** Human-readable detail for terminal states (failure/cancel reason). */
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** Actual retention window in milliseconds from creation. */
  ttl: number;
  /** Suggested milliseconds between `tasks/get` polls. */
  pollInterval: number;
}

/**
 * The stored outcome of a finished task: exactly what the original
 * `tools/call` would have returned — a tool result (success or
 * `isError` domain failure) or a JSON-RPC error (argument shape,
 * unknown tool, internal failure) — replayed by `tasks/result`.
 */
export type TaskOutcome =
  | { kind: "result"; value: unknown }
  | {
      kind: "error";
      code: number;
      name: string;
      message: string;
      category?: string;
    };

/** Counters so expiry, cancellation, and discarded late results are observable. */
export interface TaskStats {
  /** Task records currently retained (working + terminal within ttl). */
  retained: number;
  working: number;
  completed: number;
  failed: number;
  cancelled: number;
  /** Tasks removed by ttl expiry since construction. */
  expired: number;
  /** Handler results discarded because the task was already terminal/expired. */
  discardedLateResults: number;
}

/** Thrown when the registry is full of unexpired tasks and cannot accept another. */
export class TaskRegistryFullError extends Error {
  readonly code = "TASK_REGISTRY_FULL";
  constructor(message: string) {
    super(message);
    this.name = "TaskRegistryFullError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the task augmentation on `tools/call` params. Absent means
 * an ordinary synchronous call; present must be an object whose
 * only key is an optional positive-integer `ttl` (milliseconds,
 * clamped to `MAX_TASK_TTL_MS` by the registry). Anything else is
 * an error the caller surfaces as INVALID_PARAMS — silently
 * ignoring a malformed augmentation would run a call the client
 * expected to be asynchronous synchronously instead.
 */
export function parseTaskAugmentation(
  params: unknown,
): { task?: { ttl?: number } } | { error: string } {
  if (!isRecord(params) || params.task === undefined) return {};
  if (!isRecord(params.task)) return { error: "params.task must be an object" };
  for (const key of Object.keys(params.task)) {
    if (key !== "ttl") return { error: `unknown params.task field: ${key}` };
  }
  const ttl = params.task.ttl;
  if (ttl !== undefined && (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 1)) {
    return { error: "params.task.ttl must be a positive integer (milliseconds)" };
  }
  return { task: ttl !== undefined ? { ttl } : {} };
}

/**
 * Parse `tasks/get` / `tasks/result` / `tasks/cancel` params:
 * a non-empty string `taskId`, plus the guarded-surface keys
 * (`apiKey`, `_meta`) every method here accepts. Unknown keys fail
 * closed, as everywhere else on this server.
 */
export function parseTaskIdParams(
  method: string,
  params: unknown,
): { taskId: string } | { error: string } {
  if (!isRecord(params)) return { error: `${method} requires params.taskId` };
  for (const key of Object.keys(params)) {
    if (key !== "taskId" && key !== "apiKey" && key !== "_meta") {
      return { error: `unknown argument: ${key}` };
    }
  }
  if (typeof params.taskId !== "string" || params.taskId === "") {
    return { error: `${method} requires params.taskId (non-empty string)` };
  }
  return { taskId: params.taskId };
}

interface TaskRecord {
  task: McpTask;
  toolName: string;
  createdAtMs: number;
  expiresAtMs: number;
  outcome?: TaskOutcome;
}

export interface TaskRegistryOptions {
  /** Millisecond clock; injected so expiry is deterministic in tests. */
  now?: () => number;
  /** Retention window when the client requests none. Default 300000. */
  defaultTtlMs?: number;
  /** Suggested poll interval reported on task objects. Default 1000. */
  pollIntervalMs?: number;
  /** Bound on retained records (and tombstones). Default 1000. */
  maxTasks?: number;
}

/**
 * In-process registry of long-running task handles. Every public
 * method first sweeps expired records (lazy expiry), so a caller
 * can never observe a task past its ttl. The sweep returns the
 * records it removed so the server can abort still-working
 * handlers and finalize their audit records exactly once.
 */
export class TaskRegistry {
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxTasks: number;
  private readonly records = new Map<string, TaskRecord>();
  private readonly tombstones = new Map<string, number>();
  private sequence = 0;
  private expiredCount = 0;
  private discardedLateResults = 0;

  constructor(options: TaskRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TASK_TTL_MS;
    if (!Number.isInteger(defaultTtlMs) || defaultTtlMs < 1) {
      throw new Error(`defaultTtlMs must be a positive integer, got ${String(defaultTtlMs)}`);
    }
    this.defaultTtlMs = Math.min(defaultTtlMs, MAX_TASK_TTL_MS);
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS;
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1) {
      throw new Error(`pollIntervalMs must be a positive integer, got ${String(pollIntervalMs)}`);
    }
    this.pollIntervalMs = pollIntervalMs;
    const maxTasks = options.maxTasks ?? DEFAULT_MAX_TASKS;
    if (!Number.isInteger(maxTasks) || maxTasks < 1) {
      throw new Error(`maxTasks must be a positive integer, got ${String(maxTasks)}`);
    }
    this.maxTasks = maxTasks;
  }

  /**
   * Remove every record at or past its ttl deadline, remembering a
   * bounded tombstone per id. Returns the removed records (oldest
   * first) so the caller can finalize working ones.
   */
  sweepExpired(): { taskId: string; toolName: string; wasWorking: boolean }[] {
    const nowMs = this.now();
    const removed: { taskId: string; toolName: string; wasWorking: boolean }[] = [];
    for (const [taskId, record] of this.records) {
      if (nowMs >= record.expiresAtMs) {
        this.records.delete(taskId);
        this.tombstones.set(taskId, nowMs);
        this.expiredCount += 1;
        removed.push({
          taskId,
          toolName: record.toolName,
          wasWorking: record.task.status === "working",
        });
      }
    }
    while (this.tombstones.size > this.maxTasks) {
      const oldest = this.tombstones.keys().next().value as string;
      this.tombstones.delete(oldest);
    }
    return removed;
  }

  /**
   * Create a working task for `toolName`. The requested ttl is
   * clamped to the server ceiling and the actual value reported.
   * Throws `TaskRegistryFullError` when the registry already holds
   * `maxTasks` unexpired records — a bounded registry fails closed
   * instead of growing without limit.
   */
  create(toolName: string, requestedTtlMs?: number): McpTask {
    this.sweepExpired();
    if (this.records.size >= this.maxTasks) {
      throw new TaskRegistryFullError(
        `task registry is full (${this.maxTasks} retained tasks); poll or cancel existing tasks, or wait for ttl expiry`,
      );
    }
    const nowMs = this.now();
    const ttl = Math.min(requestedTtlMs ?? this.defaultTtlMs, MAX_TASK_TTL_MS);
    this.sequence += 1;
    const taskId = `mcp-task-${this.sequence}-${randomBytes(6).toString("hex")}`;
    const task: McpTask = {
      taskId,
      status: "working",
      createdAt: new Date(nowMs).toISOString(),
      lastUpdatedAt: new Date(nowMs).toISOString(),
      ttl,
      pollInterval: this.pollIntervalMs,
    };
    this.records.set(taskId, {
      task,
      toolName,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttl,
    });
    return { ...task };
  }

  /** Look up one task: the view, `"expired"`, or `undefined` when unknown. */
  get(taskId: string): McpTask | "expired" | undefined {
    this.sweepExpired();
    const record = this.records.get(taskId);
    if (record !== undefined) return { ...record.task };
    return this.tombstones.has(taskId) ? "expired" : undefined;
  }

  /**
   * The stored outcome for `tasks/result`: the outcome once
   * terminal, `"working"` while still running, `"cancelled"` for a
   * cancelled task (no result is replayed), `"expired"`, or
   * `undefined` when unknown.
   */
  outcome(taskId: string): TaskOutcome | "working" | "cancelled" | "expired" | undefined {
    this.sweepExpired();
    const record = this.records.get(taskId);
    if (record === undefined) return this.tombstones.has(taskId) ? "expired" : undefined;
    if (record.task.status === "working") return "working";
    if (record.task.status === "cancelled") return "cancelled";
    return record.outcome as TaskOutcome;
  }

  /**
   * Settle a working task with its outcome. Returns the updated
   * view, or `undefined` when the task was already terminal or
   * expired — the late result is discarded and counted, and a
   * cancelled/expired status never flips back.
   */
  settle(
    taskId: string,
    status: "completed" | "failed",
    outcome: TaskOutcome,
    statusMessage?: string,
  ): McpTask | undefined {
    this.sweepExpired();
    const record = this.records.get(taskId);
    if (record === undefined || record.task.status !== "working") {
      this.discardedLateResults += 1;
      return undefined;
    }
    record.task = {
      ...record.task,
      status,
      ...(statusMessage !== undefined ? { statusMessage } : {}),
      lastUpdatedAt: new Date(this.now()).toISOString(),
    };
    record.outcome = outcome;
    return { ...record.task };
  }

  /**
   * Cancel a working task: status flips to `cancelled` immediately
   * (the caller aborts the handler signal). Terminal tasks return
   * unchanged (idempotent). `"expired"` / `undefined` as in `get`.
   */
  cancel(taskId: string, reason?: string): McpTask | "expired" | undefined {
    this.sweepExpired();
    const record = this.records.get(taskId);
    if (record === undefined) return this.tombstones.has(taskId) ? "expired" : undefined;
    if (record.task.status !== "working") return { ...record.task };
    record.task = {
      ...record.task,
      status: "cancelled",
      statusMessage: reason ?? "cancelled by client",
      lastUpdatedAt: new Date(this.now()).toISOString(),
    };
    return { ...record.task };
  }

  /** All retained task views, oldest first (creation order). */
  list(): McpTask[] {
    this.sweepExpired();
    return [...this.records.values()]
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map((record) => ({ ...record.task }));
  }

  stats(): TaskStats {
    this.sweepExpired();
    const stats: TaskStats = {
      retained: this.records.size,
      working: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      expired: this.expiredCount,
      discardedLateResults: this.discardedLateResults,
    };
    for (const record of this.records.values()) stats[record.task.status] += 1;
    return stats;
  }
}
