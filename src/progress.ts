/**
 * MCP progress reporting and request cancellation.
 *
 * Progress: a client opts in per request by sending
 * `params._meta.progressToken` (string or number). While that
 * request runs, the server may send `notifications/progress`
 * carrying the same token, a `progress` value that must increase
 * monotonically for that token, and optionally `total` and a
 * human-readable `message`. Without a token the server sends no
 * progress at all — unsolicited progress is a protocol violation,
 * not a courtesy.
 *
 * Cancellation: a client abandons an in-flight request by sending
 * the `notifications/cancelled` notification with
 * `params.requestId` (and an optional `reason`). The server marks
 * the request cancelled; work that has not executed yet does not
 * execute, and no response is sent for the cancelled request, as
 * the MCP specification requires. Cancelling an unknown or
 * already-completed request is ignored (and counted, so the
 * no-op is observable rather than silent).
 *
 * Both mechanisms are cooperative and in-process: a synchronous
 * tool that never yields cannot be interrupted mid-run, so
 * cancellation takes effect at the points where the server is
 * actually waiting (the elicitation round-trip in
 * `handleLineAsync`) or before execution starts. Embedder tool
 * handlers receive a context (see `ToolCallContext` in
 * `server.ts`) to report progress and poll cancellation between
 * their own steps.
 */

/** Client-chosen progress token from `params._meta.progressToken`. */
export type ProgressToken = string | number;

/** One progress update for a token. `progress` must increase per token. */
export interface ProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}

/** Hard cap on a progress message, so a handler cannot flood the channel. */
export const PROGRESS_MESSAGE_MAX_LENGTH = 200;

/** Hard cap on a cancellation reason retained in stats. */
export const CANCELLATION_REASON_MAX_LENGTH = 200;

/** Thrown when an embedder reports a malformed progress update. */
export class ProgressValidationError extends Error {
  readonly code = "INVALID_PROGRESS";
  constructor(message: string) {
    super(message);
    this.name = "ProgressValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract and validate `params._meta.progressToken`. Other `_meta`
 * keys are the client's business and are ignored; a `_meta` that is
 * not an object, or a token that is neither a non-empty string nor
 * a finite number, is an error the caller surfaces as
 * INVALID_PARAMS — silently dropping a malformed token would leave
 * the client waiting for progress that never comes.
 */
export function parseProgressToken(
  params: unknown,
): { token?: ProgressToken } | { error: string } {
  if (!isRecord(params) || params._meta === undefined) return {};
  if (!isRecord(params._meta)) return { error: "params._meta must be an object" };
  const token = params._meta.progressToken;
  if (token === undefined) return {};
  if (typeof token === "string" && token !== "") return { token };
  if (typeof token === "number" && Number.isFinite(token)) return { token };
  return { error: "params._meta.progressToken must be a non-empty string or a finite number" };
}

/**
 * Validate one progress update before it goes on the wire:
 * `progress` a finite number >= 0, `total` (when present) finite,
 * > 0, and >= progress, `message` (when present) a non-empty
 * string within the length cap. Throws `ProgressValidationError`.
 */
export function validateProgressUpdate(update: ProgressUpdate): ProgressUpdate {
  if (!isRecord(update)) {
    throw new ProgressValidationError("progress update must be an object");
  }
  const { progress, total, message } = update;
  if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0) {
    throw new ProgressValidationError(
      `progress must be a finite number >= 0, got ${String(progress)}`,
    );
  }
  if (total !== undefined) {
    if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) {
      throw new ProgressValidationError(`total must be a finite number > 0, got ${String(total)}`);
    }
    if (progress > total) {
      throw new ProgressValidationError(`progress ${progress} exceeds total ${total}`);
    }
  }
  if (message !== undefined) {
    if (typeof message !== "string" || message === "") {
      throw new ProgressValidationError("progress message must be a non-empty string");
    }
    if (message.length > PROGRESS_MESSAGE_MAX_LENGTH) {
      throw new ProgressValidationError(
        `progress message exceeds ${PROGRESS_MESSAGE_MAX_LENGTH} characters`,
      );
    }
  }
  return {
    progress,
    ...(total !== undefined ? { total } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

/** Parse `notifications/cancelled` params; malformed shapes return an error. */
export function parseCancelledParams(
  params: unknown,
): { requestId: string | number; reason?: string } | { error: string } {
  if (!isRecord(params)) return { error: "notifications/cancelled params must be an object" };
  const { requestId, reason } = params;
  if (
    !(typeof requestId === "string" && requestId !== "") &&
    !(typeof requestId === "number" && Number.isFinite(requestId))
  ) {
    return { error: "notifications/cancelled requires params.requestId (string or number)" };
  }
  if (reason !== undefined && typeof reason !== "string") {
    return { error: "notifications/cancelled params.reason must be a string" };
  }
  return {
    requestId,
    ...(reason !== undefined && reason !== ""
      ? { reason: reason.slice(0, CANCELLATION_REASON_MAX_LENGTH) }
      : {}),
  };
}

/** Cancellation counters, so ignored cancels are observable. */
export interface CancellationStats {
  /** Requests currently in flight (begun, not yet ended). */
  inFlight: number;
  /** In-flight requests a cancellation actually marked. */
  cancelled: number;
  /** Cancellations for unknown, completed, or already-cancelled ids. */
  ignored: number;
}

interface InFlightRequest {
  cancelled: boolean;
  reason?: string;
}

/**
 * Registry of in-flight request ids and their cancellation state.
 * Ids are keyed with their type, so numeric `1` and string `"1"`
 * are different requests, as JSON-RPC intends.
 */
export class RequestTracker {
  private readonly inFlight = new Map<string, InFlightRequest>();
  private cancelledCount = 0;
  private ignoredCount = 0;

  private static key(id: string | number): string {
    return `${typeof id}:${String(id)}`;
  }

  /**
   * Register a request as in flight. Returns false when the id is
   * already in flight (a client reusing a live id); the original
   * registration stands.
   */
  begin(id: string | number): boolean {
    const key = RequestTracker.key(id);
    if (this.inFlight.has(key)) return false;
    this.inFlight.set(key, { cancelled: false });
    return true;
  }

  /**
   * Mark an in-flight request cancelled. Returns true when this
   * call newly cancelled it; unknown, completed, and repeat
   * cancellations return false and are counted as ignored.
   */
  cancel(id: string | number, reason?: string): boolean {
    const entry = this.inFlight.get(RequestTracker.key(id));
    if (entry === undefined || entry.cancelled) {
      this.ignoredCount += 1;
      return false;
    }
    entry.cancelled = true;
    if (reason !== undefined) entry.reason = reason;
    this.cancelledCount += 1;
    return true;
  }

  isCancelled(id: string | number): boolean {
    return this.inFlight.get(RequestTracker.key(id))?.cancelled === true;
  }

  /** The reason the client gave for cancelling, when it gave one. */
  cancellationReason(id: string | number): string | undefined {
    return this.inFlight.get(RequestTracker.key(id))?.reason;
  }

  /** Drop a request from the registry once its handling is over. */
  end(id: string | number): void {
    this.inFlight.delete(RequestTracker.key(id));
  }

  stats(): CancellationStats {
    return {
      inFlight: this.inFlight.size,
      cancelled: this.cancelledCount,
      ignored: this.ignoredCount,
    };
  }
}
