/**
 * Bounded inbound queue with backpressure for `tools/call`.
 *
 * Rate limiting (see `audit.ts`) bounds how often a credential may
 * call; it does not bound how many calls are executing at once. A
 * slow handler plus a retrying agent fleet would otherwise pile
 * work up without limit behind it. This queue caps concurrency on
 * three axes at once — global in-flight, per-tool in-flight, and
 * per-principal in-flight (so one caller cannot occupy every slot
 * and starve the rest) — and bounds the waiting room behind them:
 * at most `maxQueueLength` callers may wait, each for at most
 * `queueWaitTimeoutMs`. Past that, admission fails fast with the
 * named `SERVER_OVERLOADED` verdict and a `retryAfterMs` hint
 * instead of queueing unboundedly behind a stuck handler.
 *
 * Admission is synchronous and atomic (single-threaded event loop,
 * no `await` between the check and the reservation), so the verdict
 * a caller gets is the state it reserved:
 *
 * - `acquired` — a slot is held; the lease must be released exactly
 *   when execution settles (release is idempotent).
 * - `queued` — the caller holds a bounded waiting position; the
 *   promise resolves with a lease when a slot frees, or rejects
 *   with `QUEUE_WAIT_TIMEOUT` (the handler must never run) or
 *   `QUEUE_WAIT_CANCELLED` (the caller's `AbortSignal` fired while
 *   waiting, releasing the position immediately).
 * - `rejected` — saturated and the waiting room is full (or the
 *   caller declared `wait: false`, the synchronous `tools/call`
 *   path, which cannot block): `SERVER_OVERLOADED`, fail fast.
 *
 * Fairness: a new arrival is admitted immediately only when the
 * waiting room is empty and every cap has room — nobody jumps the
 * queue. When a slot frees, waiters are promoted in arrival order,
 * skipping (not blocking on) a waiter whose per-tool or
 * per-principal cap is still saturated, so one hot tool cannot
 * head-of-line-block unrelated work behind it.
 *
 * Honest boundary: this is a process-local queue. It bounds one
 * server process; it is not distributed rate limiting, and a second
 * replica has its own slots. Principal identity is whatever string
 * the embedder passes (the server passes a credential fingerprint,
 * never a plaintext key or token), and only counts — never the
 * principal strings — appear in stats.
 */

export const SERVER_OVERLOADED = "SERVER_OVERLOADED";
export const QUEUE_WAIT_TIMEOUT = "QUEUE_WAIT_TIMEOUT";
export const QUEUE_WAIT_CANCELLED = "QUEUE_WAIT_CANCELLED";

export const DEFAULT_MAX_IN_FLIGHT = 64;
export const DEFAULT_MAX_IN_FLIGHT_PER_TOOL = 32;
export const DEFAULT_MAX_IN_FLIGHT_PER_PRINCIPAL = 32;
export const DEFAULT_MAX_QUEUE_LENGTH = 128;
export const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 5000;
export const DEFAULT_RETRY_AFTER_MS = 1000;

const MAX_IN_FLIGHT_CEILING = 10000;
const MAX_QUEUE_LENGTH_CEILING = 100000;
const MAX_WAIT_MS_CEILING = 3600000;

export type BackpressureErrorCode =
  | "BACKPRESSURE_INVALID_CONFIG"
  | "BACKPRESSURE_INVALID_ADMISSION"
  | typeof QUEUE_WAIT_TIMEOUT
  | typeof QUEUE_WAIT_CANCELLED;

export class BackpressureError extends Error {
  readonly code: BackpressureErrorCode;
  readonly retryAfterMs?: number;
  constructor(code: BackpressureErrorCode, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "BackpressureError";
    this.code = code;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export interface BackpressureOptions {
  /** Global in-flight ceiling. Default 64. */
  maxInFlight?: number;
  /** In-flight ceiling for one tool name. Default 32. */
  maxInFlightPerTool?: number;
  /** In-flight ceiling for one principal. Default 32. */
  maxInFlightPerPrincipal?: number;
  /** Waiting-room bound; 0 means never wait, fail fast. Default 128. */
  maxQueueLength?: number;
  /** Longest a queued caller waits before `QUEUE_WAIT_TIMEOUT`. Default 5000. */
  queueWaitTimeoutMs?: number;
  /** Retry hint carried by overload verdicts. Default 1000. */
  retryAfterMs?: number;
}

/** Which cap refused admission, in the order caps are checked. */
export type OverloadLimit = "global" | "per_tool" | "per_principal" | "queue_full" | "queue_ahead";

export interface BackpressureLease {
  readonly tool: string;
  /** Release the slot; returns false when already released. */
  release(): boolean;
}

export type Admission =
  | { kind: "acquired"; lease: BackpressureLease }
  | { kind: "queued"; position: number; lease: Promise<BackpressureLease> }
  | {
      kind: "rejected";
      code: typeof SERVER_OVERLOADED;
      limit: OverloadLimit;
      retryAfterMs: number;
    };

export interface BackpressureStats {
  inFlight: number;
  queued: number;
  maxInFlight: number;
  maxInFlightPerTool: number;
  maxInFlightPerPrincipal: number;
  maxQueueLength: number;
  queueWaitTimeoutMs: number;
  retryAfterMs: number;
  /** Current in-flight count per tool (only tools holding a slot). */
  inFlightByTool: Record<string, number>;
  /** Distinct principals currently holding at least one slot. */
  principalsInFlight: number;
  admitted: number;
  queuedTotal: number;
  promoted: number;
  rejectedOverloaded: number;
  waitTimeouts: number;
  cancelledWaiters: number;
  peakInFlight: number;
  peakQueued: number;
}

interface Waiter {
  tool: string;
  principal: string;
  resolve: (lease: BackpressureLease) => void;
  reject: (err: BackpressureError) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  signal?: AbortSignal | undefined;
  settled: boolean;
}

const OPTION_KEYS: ReadonlySet<string> = new Set([
  "maxInFlight",
  "maxInFlightPerTool",
  "maxInFlightPerPrincipal",
  "maxQueueLength",
  "queueWaitTimeoutMs",
  "retryAfterMs",
]);

function checkInt(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BackpressureError(
      "BACKPRESSURE_INVALID_CONFIG",
      `${name} must be an integer between ${min} and ${max}, got ${String(value)}`,
    );
  }
  return value;
}

function checkLabel(name: string, value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 256) {
    throw new BackpressureError(
      "BACKPRESSURE_INVALID_ADMISSION",
      `${name} must be a non-empty string of at most 256 characters`,
    );
  }
  return value;
}

export class BoundedInboundQueue {
  readonly maxInFlight: number;
  readonly maxInFlightPerTool: number;
  readonly maxInFlightPerPrincipal: number;
  readonly maxQueueLength: number;
  readonly queueWaitTimeoutMs: number;
  readonly retryAfterMs: number;

  private inFlight = 0;
  private readonly byTool = new Map<string, number>();
  private readonly byPrincipal = new Map<string, number>();
  private readonly waiters: Waiter[] = [];
  private admitted = 0;
  private queuedTotal = 0;
  private promoted = 0;
  private rejectedOverloaded = 0;
  private waitTimeouts = 0;
  private cancelledWaiters = 0;
  private peakInFlight = 0;
  private peakQueued = 0;

  constructor(options: BackpressureOptions = {}) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new BackpressureError(
        "BACKPRESSURE_INVALID_CONFIG",
        "backpressure options must be an object",
      );
    }
    for (const key of Object.keys(options)) {
      if (!OPTION_KEYS.has(key)) {
        throw new BackpressureError(
          "BACKPRESSURE_INVALID_CONFIG",
          `unknown backpressure option: ${key}`,
        );
      }
    }
    this.maxInFlight = checkInt(
      "maxInFlight",
      options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
      1,
      MAX_IN_FLIGHT_CEILING,
    );
    this.maxInFlightPerTool = checkInt(
      "maxInFlightPerTool",
      options.maxInFlightPerTool ?? DEFAULT_MAX_IN_FLIGHT_PER_TOOL,
      1,
      MAX_IN_FLIGHT_CEILING,
    );
    this.maxInFlightPerPrincipal = checkInt(
      "maxInFlightPerPrincipal",
      options.maxInFlightPerPrincipal ?? DEFAULT_MAX_IN_FLIGHT_PER_PRINCIPAL,
      1,
      MAX_IN_FLIGHT_CEILING,
    );
    this.maxQueueLength = checkInt(
      "maxQueueLength",
      options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH,
      0,
      MAX_QUEUE_LENGTH_CEILING,
    );
    this.queueWaitTimeoutMs = checkInt(
      "queueWaitTimeoutMs",
      options.queueWaitTimeoutMs ?? DEFAULT_QUEUE_WAIT_TIMEOUT_MS,
      1,
      MAX_WAIT_MS_CEILING,
    );
    this.retryAfterMs = checkInt(
      "retryAfterMs",
      options.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS,
      1,
      MAX_WAIT_MS_CEILING,
    );
  }

  /** The first saturated cap for this caller, or null when a slot is free. */
  private saturatedLimit(tool: string, principal: string): OverloadLimit | null {
    if (this.inFlight >= this.maxInFlight) return "global";
    if ((this.byTool.get(tool) ?? 0) >= this.maxInFlightPerTool) return "per_tool";
    if ((this.byPrincipal.get(principal) ?? 0) >= this.maxInFlightPerPrincipal) {
      return "per_principal";
    }
    return null;
  }

  private grant(tool: string, principal: string): BackpressureLease {
    this.inFlight += 1;
    this.byTool.set(tool, (this.byTool.get(tool) ?? 0) + 1);
    this.byPrincipal.set(principal, (this.byPrincipal.get(principal) ?? 0) + 1);
    this.admitted += 1;
    if (this.inFlight > this.peakInFlight) this.peakInFlight = this.inFlight;
    let released = false;
    return {
      tool,
      release: (): boolean => {
        if (released) return false;
        released = true;
        this.inFlight -= 1;
        const toolCount = (this.byTool.get(tool) ?? 1) - 1;
        if (toolCount <= 0) this.byTool.delete(tool);
        else this.byTool.set(tool, toolCount);
        const principalCount = (this.byPrincipal.get(principal) ?? 1) - 1;
        if (principalCount <= 0) this.byPrincipal.delete(principal);
        else this.byPrincipal.set(principal, principalCount);
        this.promoteWaiters();
        return true;
      },
    };
  }

  private promoteWaiters(): void {
    let index = 0;
    while (index < this.waiters.length) {
      const waiter = this.waiters[index] as Waiter;
      if (this.saturatedLimit(waiter.tool, waiter.principal) !== null) {
        index += 1; // capped on its own axis; later waiters may still fit
        continue;
      }
      this.waiters.splice(index, 1);
      waiter.settled = true;
      clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      this.promoted += 1;
      waiter.resolve(this.grant(waiter.tool, waiter.principal));
      // Do not advance: the next waiter shifted into this index.
    }
  }

  /**
   * Reserve a slot, a bounded waiting position, or a named refusal.
   * `wait: false` is the fail-fast path for callers that cannot
   * block; `signal` cancels a waiting position the moment it fires.
   */
  admit(
    tool: string,
    principal: string,
    options: { wait?: boolean; signal?: AbortSignal } = {},
  ): Admission {
    checkLabel("tool", tool);
    checkLabel("principal", principal);
    const wait = options.wait ?? true;
    const signal = options.signal;
    if (signal?.aborted) {
      this.cancelledWaiters += 1;
      throw new BackpressureError(
        QUEUE_WAIT_CANCELLED,
        `queued ${tool} call was cancelled before admission; the handler never ran`,
      );
    }
    const saturated = this.saturatedLimit(tool, principal);
    if (saturated === null && this.waiters.length === 0) {
      return { kind: "acquired", lease: this.grant(tool, principal) };
    }
    if (!wait) {
      this.rejectedOverloaded += 1;
      return {
        kind: "rejected",
        code: SERVER_OVERLOADED,
        limit: saturated ?? "queue_ahead",
        retryAfterMs: this.retryAfterMs,
      };
    }
    if (this.waiters.length >= this.maxQueueLength) {
      this.rejectedOverloaded += 1;
      return {
        kind: "rejected",
        code: SERVER_OVERLOADED,
        limit: "queue_full",
        retryAfterMs: this.retryAfterMs,
      };
    }
    this.queuedTotal += 1;
    const lease = new Promise<BackpressureLease>((resolve, reject) => {
      const waiter: Waiter = {
        tool,
        principal,
        resolve,
        reject,
        signal,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          signal?.removeEventListener("abort", waiter.onAbort);
          this.waitTimeouts += 1;
          reject(
            new BackpressureError(
              QUEUE_WAIT_TIMEOUT,
              `queued ${tool} call waited ${this.queueWaitTimeoutMs}ms without a slot; the handler never ran, retry later`,
              this.retryAfterMs,
            ),
          );
        }, this.queueWaitTimeoutMs),
        onAbort: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) this.waiters.splice(at, 1);
          clearTimeout(waiter.timer);
          this.cancelledWaiters += 1;
          reject(
            new BackpressureError(
              QUEUE_WAIT_CANCELLED,
              `queued ${tool} call was cancelled while waiting; the handler never ran`,
            ),
          );
        },
      };
      waiter.timer.unref?.();
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.waiters.push(waiter);
      if (this.waiters.length > this.peakQueued) this.peakQueued = this.waiters.length;
    });
    return { kind: "queued", position: this.waiters.length, lease };
  }

  stats(): BackpressureStats {
    return {
      inFlight: this.inFlight,
      queued: this.waiters.length,
      maxInFlight: this.maxInFlight,
      maxInFlightPerTool: this.maxInFlightPerTool,
      maxInFlightPerPrincipal: this.maxInFlightPerPrincipal,
      maxQueueLength: this.maxQueueLength,
      queueWaitTimeoutMs: this.queueWaitTimeoutMs,
      retryAfterMs: this.retryAfterMs,
      inFlightByTool: Object.fromEntries(
        [...this.byTool.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
      principalsInFlight: this.byPrincipal.size,
      admitted: this.admitted,
      queuedTotal: this.queuedTotal,
      promoted: this.promoted,
      rejectedOverloaded: this.rejectedOverloaded,
      waitTimeouts: this.waitTimeouts,
      cancelledWaiters: this.cancelledWaiters,
      peakInFlight: this.peakInFlight,
      peakQueued: this.peakQueued,
    };
  }
}
