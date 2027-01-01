/**
 * Idempotency keys for `tools/call`.
 *
 * An agent that retries a tool call after a timeout cannot tell
 * whether the first attempt executed. A client that sends
 * `params._meta.idempotencyKey` makes the retry safe: the first
 * successful result is recorded under the key, scoped to the
 * authenticated caller and the tool name, and a retry with the
 * same key and the same arguments replays the recorded result
 * (marked `idempotencyReplayed: true` in the result `_meta`)
 * instead of re-executing side effects. The same key with
 * different arguments is refused by name
 * (`IDEMPOTENCY_KEY_REUSE`) — a key names one operation, not a
 * slot the client may repurpose. A retry that arrives while the
 * first attempt is still executing is refused by name
 * (`IDEMPOTENCY_IN_FLIGHT`) rather than queued or duplicated;
 * for a task-augmented call the recorded result is the task
 * handle itself, so a retry replays the same handle (bound to
 * the same task id) while the work is still running.
 *
 * Only success is recorded. A call that fails — domain error,
 * invalid arguments, rate limit, a full task registry — releases
 * its key, so a corrected or later retry may execute. Records
 * expire a configured TTL after completion (expiring exactly at
 * the deadline counts as expired; an in-flight reservation never
 * expires under its handler) and the store is capacity-bounded:
 * admitting a new key past capacity evicts the oldest completed
 * record (counted, and named on the admitting call's audit
 * record), and a store full of in-flight reservations refuses
 * new keyed work by name (`IDEMPOTENCY_STORE_FULL`) instead of
 * executing it unrecorded. Replay does not extend the TTL and
 * does not refresh eviction order.
 *
 * Honest boundary: the store is process memory. It deduplicates
 * retries against this process only — a restart, or a second
 * replica behind a load balancer, forgets every key, so this is
 * not a distributed exactly-once guarantee. Keys are never stored
 * in the audit log; only a SHA-256 fingerprint is.
 */

import { createHash } from "node:crypto";

/** Named code when a key is reused with different arguments. */
export const IDEMPOTENCY_KEY_REUSE = "IDEMPOTENCY_KEY_REUSE";

/** Named code when a retry arrives while the first attempt runs. */
export const IDEMPOTENCY_IN_FLIGHT = "IDEMPOTENCY_IN_FLIGHT";

/** Named code when the bounded store holds only in-flight keys. */
export const IDEMPOTENCY_STORE_FULL = "IDEMPOTENCY_STORE_FULL";

/** Named code for a malformed `params._meta.idempotencyKey`. */
export const INVALID_IDEMPOTENCY_KEY = "INVALID_IDEMPOTENCY_KEY";

/** Longest accepted idempotency key, in characters. */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

/** Default retention of a completed record (24 hours). */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000;

/** Hard ceiling on the configured retention (7 days). */
export const MAX_IDEMPOTENCY_TTL_MS = 604_800_000;

/** Default bound on retained records (in-flight + completed). */
export const DEFAULT_MAX_IDEMPOTENCY_KEYS = 1_000;

/** Hard ceiling on the configured record bound. */
export const MAX_IDEMPOTENCY_KEYS = 100_000;

// UUIDs, ULIDs, and client-minted operation ids fit; whitespace,
// control characters, and shell/URL punctuation do not — a key is
// an opaque identifier, never free text.
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~:-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract and validate `params._meta.idempotencyKey`. Absent means
 * an ordinary unkeyed call. Present but malformed — not a string,
 * empty, over the length cap, or outside the identifier charset —
 * is an error the caller surfaces by name; silently ignoring a
 * malformed key would execute a call the client believed was
 * deduplicated.
 */
export function parseIdempotencyKey(
  params: unknown,
): { key?: string } | { error: string } {
  if (!isRecord(params) || params._meta === undefined) return {};
  if (!isRecord(params._meta)) return { error: "params._meta must be an object" };
  const key = params._meta.idempotencyKey;
  if (key === undefined) return {};
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    return {
      error:
        `params._meta.idempotencyKey must be 1-${IDEMPOTENCY_KEY_MAX_LENGTH} characters ` +
        "of [A-Za-z0-9._~:-] starting with an alphanumeric",
    };
  }
  return { key };
}

/** True when params carry an idempotency key field at all (valid or not). */
export function hasIdempotencyKey(params: unknown): boolean {
  return (
    isRecord(params) && isRecord(params._meta) && params._meta.idempotencyKey !== undefined
  );
}

/** `sha256:<first 16 hex>` of a key, for audit and result `_meta`. */
export function fingerprintIdempotencyKey(key: string): string {
  const hex = createHash("sha256").update(key, "utf8").digest("hex");
  return `sha256:${hex.slice(0, 16)}`;
}

/** Counters so replay, expiry, and eviction are observable. */
export interface IdempotencyStats {
  /** Records currently retained (in-flight + completed). */
  retained: number;
  inFlight: number;
  completed: number;
  /** Retries answered from a recorded result, without executing. */
  replayed: number;
  /** Same-key-different-arguments refusals. */
  reuseRejected: number;
  /** Retries refused while the first attempt was still running. */
  inFlightRejected: number;
  /** Completed records removed by TTL expiry. */
  expired: number;
  /** Completed records evicted to admit a new key at capacity. */
  evicted: number;
  /** New keyed calls refused because every slot was in flight. */
  storeFullRejected: number;
}

/**
 * The verdict for one keyed call. `execute` carries the reservation
 * the caller must complete or release; `replay` carries a defensive
 * copy of the recorded payload (and the bound task id, for a
 * task-augmented call whose recorded result is its handle).
 */
export type IdempotencyDecision =
  | {
      kind: "execute";
      reservationId: number;
      /** Completed records evicted to admit this key (0 or 1). */
      evicted: number;
      /** True when an expired record under this key was replaced. */
      expiredPrior: boolean;
    }
  | { kind: "replay"; payload: unknown; taskId?: string }
  | { kind: "reuse" }
  | { kind: "in_flight" }
  | { kind: "store_full" };

export interface IdempotencyStoreOptions {
  /** Millisecond clock; injected so TTL expiry is deterministic. */
  now?: () => number;
  /** Retention of a completed record. Default 86400000 (24h). */
  ttlMs?: number;
  /** Bound on retained records. Default 1000. */
  maxKeys?: number;
}

interface IdempotencyRecord {
  requestFingerprint: string;
  reservationId: number;
  state: "in_flight" | "completed";
  /** Completion deadline; set only once completed. */
  expiresAtMs?: number;
  payload?: unknown;
  taskId?: string;
}

/** JSON round-trip copy: the snapshot exactly as it went on the wire. */
function snapshot(value: unknown): unknown {
  return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);
}

/**
 * Bounded in-process idempotency store. The caller composes the
 * scope (authenticated caller + tool name); the store keys records
 * by scope + key and compares the request fingerprint the caller
 * computed over the tool, arguments, and execution shape.
 */
export class IdempotencyStore {
  readonly ttlMs: number;
  readonly maxKeys: number;
  private readonly now: () => number;
  private readonly records = new Map<string, IdempotencyRecord>();
  private nextReservationId = 1;
  private replayedCount = 0;
  private reuseRejectedCount = 0;
  private inFlightRejectedCount = 0;
  private expiredCount = 0;
  private evictedCount = 0;
  private storeFullRejectedCount = 0;

  constructor(options: IdempotencyStoreOptions = {}) {
    const ttlMs = options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_IDEMPOTENCY_TTL_MS) {
      throw new Error(
        `idempotency ttlMs must be an integer between 1 and ${MAX_IDEMPOTENCY_TTL_MS}, got ${String(ttlMs)}`,
      );
    }
    const maxKeys = options.maxKeys ?? DEFAULT_MAX_IDEMPOTENCY_KEYS;
    if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > MAX_IDEMPOTENCY_KEYS) {
      throw new Error(
        `idempotency maxKeys must be an integer between 1 and ${MAX_IDEMPOTENCY_KEYS}, got ${String(maxKeys)}`,
      );
    }
    this.ttlMs = ttlMs;
    this.maxKeys = maxKeys;
    this.now = options.now ?? (() => Date.now());
  }

  private static composite(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  /** Drop completed records at or past their deadline. Returns removals. */
  private sweepExpired(): number {
    const nowMs = this.now();
    let removed = 0;
    for (const [composite, record] of this.records) {
      if (
        record.state === "completed" &&
        record.expiresAtMs !== undefined &&
        nowMs >= record.expiresAtMs
      ) {
        this.records.delete(composite);
        removed += 1;
      }
    }
    this.expiredCount += removed;
    return removed;
  }

  /**
   * Decide one keyed call: replay a recorded result, refuse reuse
   * or an in-flight duplicate by name, or reserve the key for
   * execution. Expiry is enforced first, so an expired record
   * never replays and never forces an eviction.
   */
  begin(scope: string, key: string, requestFingerprint: string): IdempotencyDecision {
    const composite = IdempotencyStore.composite(scope, key);
    const prior = this.records.get(composite);
    const priorExpired =
      prior !== undefined &&
      prior.state === "completed" &&
      prior.expiresAtMs !== undefined &&
      this.now() >= prior.expiresAtMs;
    this.sweepExpired();
    const existing = this.records.get(composite);
    if (existing !== undefined) {
      if (existing.requestFingerprint !== requestFingerprint) {
        this.reuseRejectedCount += 1;
        return { kind: "reuse" };
      }
      if (existing.state === "in_flight") {
        this.inFlightRejectedCount += 1;
        return { kind: "in_flight" };
      }
      this.replayedCount += 1;
      return {
        kind: "replay",
        payload: snapshot(existing.payload),
        ...(existing.taskId !== undefined ? { taskId: existing.taskId } : {}),
      };
    }
    let evicted = 0;
    if (this.records.size >= this.maxKeys) {
      // Evict the oldest completed record; an in-flight reservation
      // is never evicted under its handler.
      for (const [candidate, record] of this.records) {
        if (record.state === "completed") {
          this.records.delete(candidate);
          evicted = 1;
          this.evictedCount += 1;
          break;
        }
      }
      if (evicted === 0) {
        this.storeFullRejectedCount += 1;
        return { kind: "store_full" };
      }
    }
    const reservationId = this.nextReservationId;
    this.nextReservationId += 1;
    this.records.set(composite, {
      requestFingerprint,
      reservationId,
      state: "in_flight",
    });
    return { kind: "execute", reservationId, evicted, expiredPrior: priorExpired };
  }

  /**
   * Record a successful result under a reservation. Returns false
   * when the reservation no longer owns the key (released and
   * re-reserved meanwhile), so a stale completion never overwrites
   * a newer attempt. The payload is snapshotted as JSON: later
   * mutation of the handler's object cannot rewrite history.
   */
  complete(
    scope: string,
    key: string,
    reservationId: number,
    payload: unknown,
    taskId?: string,
  ): boolean {
    const record = this.records.get(IdempotencyStore.composite(scope, key));
    if (record === undefined || record.reservationId !== reservationId) return false;
    record.state = "completed";
    record.payload = snapshot(payload);
    if (taskId !== undefined) record.taskId = taskId;
    record.expiresAtMs = this.now() + this.ttlMs;
    return true;
  }

  /**
   * Release a reservation whose attempt failed, so a later retry
   * may execute. Only the owning reservation can release, and a
   * completed record is never released.
   */
  release(scope: string, key: string, reservationId: number): boolean {
    const composite = IdempotencyStore.composite(scope, key);
    const record = this.records.get(composite);
    if (
      record === undefined ||
      record.reservationId !== reservationId ||
      record.state !== "in_flight"
    ) {
      return false;
    }
    this.records.delete(composite);
    return true;
  }

  stats(): IdempotencyStats {
    this.sweepExpired();
    let inFlight = 0;
    let completed = 0;
    for (const record of this.records.values()) {
      if (record.state === "in_flight") inFlight += 1;
      else completed += 1;
    }
    return {
      retained: this.records.size,
      inFlight,
      completed,
      replayed: this.replayedCount,
      reuseRejected: this.reuseRejectedCount,
      inFlightRejected: this.inFlightRejectedCount,
      expired: this.expiredCount,
      evicted: this.evictedCount,
      storeFullRejected: this.storeFullRejectedCount,
    };
  }
}
