/**
 * Resumable session event store: the server half of MCP streamable
 * HTTP resumability (the `Last-Event-ID` replay pattern), kept
 * transport-agnostic so an embedder can wire it to SSE, a websocket,
 * or an in-process reconnect.
 *
 * Every eligible server notification is sequenced with a monotonic
 * event id (starting at 1, never reused within the process) and kept
 * in a bounded ring. A reconnecting client reports the last id it
 * saw; `replayAfter` returns exactly the events after it, in order.
 * If that id has already been evicted from the ring — or is ahead of
 * everything this process has issued, so continuity cannot be
 * proved — replay fails with a named `EVENT_GAP` instead of silently
 * skipping events: the client must resync from scratch (re-list,
 * re-read) rather than trust a partial stream.
 *
 * Replay is read-only: it never re-executes a tool, never re-sends a
 * completed request's response, and never re-delivers through the
 * live sink. Only notifications are stored; request/response pairs
 * are not events.
 *
 * The store is in-process memory. It survives a client reconnect and
 * a fresh `initialize` in the same process (that is the point), but
 * it is not durable storage: a process restart loses it, and ids
 * restart from 1, which a client detects as an `EVENT_GAP` when it
 * presents an id from the previous incarnation that is ahead of the
 * new store.
 */

/** Default ring capacity: events retained for replay. */
export const DEFAULT_EVENT_STORE_CAPACITY = 256;
/** Hard ceiling on ring capacity, so a typo cannot pin unbounded memory. */
export const MAX_EVENT_STORE_CAPACITY = 10000;

/** One sequenced server notification retained for replay. */
export interface StoredServerEvent {
  /** Monotonic id, starting at 1, unique within the process. */
  id: number;
  method: string;
  params: Record<string, unknown>;
}

export interface EventStoreOptions {
  /** Ring capacity. Default 256, ceiling 10000. */
  capacity?: number;
}

export interface EventStoreStats {
  capacity: number;
  /** Events currently retained. */
  retained: number;
  /** Events ever recorded (including evicted ones). */
  recorded: number;
  /** Events dropped because the ring was full. */
  evicted: number;
  /** Id of the oldest retained event, or null when empty. */
  oldestId: number | null;
  /** Id of the most recent event, or 0 when none recorded yet. */
  latestId: number;
}

/** Malformed event-store configuration; thrown at construction. */
export class EventStoreConfigError extends Error {
  readonly code = "EVENT_STORE_CONFIG";
  constructor(message: string) {
    super(message);
    this.name = "EventStoreConfigError";
  }
}

/** A `Last-Event-ID` that is not a non-negative integer. */
export class InvalidLastEventIdError extends Error {
  readonly code = "INVALID_LAST_EVENT_ID";
  constructor(value: unknown) {
    super(
      `Last-Event-ID must be a non-negative integer, got ${JSON.stringify(value) ?? String(value)}`,
    );
    this.name = "InvalidLastEventIdError";
  }
}

/**
 * The requested replay point cannot be served contiguously: the id
 * was evicted, or it is ahead of this store. The client must do a
 * full resync; `oldestId`/`latestId` say what the store can prove.
 */
export class EventGapError extends Error {
  readonly code = "EVENT_GAP";
  readonly requiresResync = true;
  constructor(
    readonly requestedId: number,
    readonly oldestId: number | null,
    readonly latestId: number,
  ) {
    super(
      `EVENT_GAP: cannot replay after event ${requestedId} ` +
        `(oldest retained: ${oldestId ?? "none"}, latest: ${latestId}); full resync required`,
    );
    this.name = "EventGapError";
  }
}

/**
 * Parse a client-supplied `Last-Event-ID` (a header string on a real
 * transport, a number in-process). `0` means "from the beginning".
 * Anything else malformed fails closed.
 */
export function parseLastEventId(value: unknown): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    throw new InvalidLastEventIdError(value);
  }
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new InvalidLastEventIdError(value);
}

const REDACTED_KEYS = new Set([
  "apikey",
  "authorization",
  "password",
  "secret",
  "accesstoken",
  "refreshtoken",
  "clientsecret",
]);

/**
 * Deep-copy notification params for storage, redacting credential-
 * shaped keys (the audit discipline: a retained event must never
 * become a place a secret sits in plaintext). `progressToken` is an
 * opaque client correlation id, not a credential, and is kept so a
 * replayed progress event still correlates. Non-JSON values are
 * dropped by the round-trip, matching what a wire transport could
 * have carried anyway.
 */
export function redactEventParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = REDACTED_KEYS.has(key.toLowerCase()) ? "[redacted]" : walk(entry);
      }
      return out;
    }
    return value;
  };
  return JSON.parse(JSON.stringify(walk(params))) as Record<string, unknown>;
}

export class SessionEventStore {
  private readonly capacity: number;
  private readonly ring: StoredServerEvent[] = [];
  private nextId = 1;
  private recorded = 0;
  private evicted = 0;

  constructor(options: EventStoreOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_EVENT_STORE_CAPACITY;
    if (
      !Number.isInteger(capacity) ||
      capacity < 1 ||
      capacity > MAX_EVENT_STORE_CAPACITY
    ) {
      throw new EventStoreConfigError(
        `event store capacity must be an integer between 1 and ${MAX_EVENT_STORE_CAPACITY}, got ${String(capacity)}`,
      );
    }
    this.capacity = capacity;
  }

  /**
   * Sequence and retain one notification. Returns the stored event
   * (a copy the caller may mutate without corrupting the ring).
   * When the ring is full the oldest event is evicted and counted —
   * eviction is named in stats, never silent.
   */
  append(method: string, params: Record<string, unknown>): StoredServerEvent {
    const event: StoredServerEvent = {
      id: this.nextId,
      method,
      params: redactEventParams(params),
    };
    this.nextId += 1;
    this.recorded += 1;
    this.ring.push(event);
    if (this.ring.length > this.capacity) {
      this.ring.shift();
      this.evicted += 1;
    }
    return this.copy(event);
  }

  /**
   * Events after `lastEventId`, oldest first, as defensive copies.
   * Exactly-at-latest (and `0` on an empty store) returns `[]`.
   * An evicted or future id throws `EventGapError` — replay never
   * silently skips the missing span.
   */
  replayAfter(lastEventId: unknown): StoredServerEvent[] {
    const requested = parseLastEventId(lastEventId);
    const latestId = this.nextId - 1;
    const oldestId = this.ring[0]?.id ?? null;
    if (requested > latestId) {
      throw new EventGapError(requested, oldestId, latestId);
    }
    if (requested === latestId) return [];
    // requested < latestId, so the next event must be retained.
    if (oldestId === null || requested < oldestId - 1) {
      throw new EventGapError(requested, oldestId, latestId);
    }
    return this.ring.filter((event) => event.id > requested).map((e) => this.copy(e));
  }

  stats(): EventStoreStats {
    return {
      capacity: this.capacity,
      retained: this.ring.length,
      recorded: this.recorded,
      evicted: this.evicted,
      oldestId: this.ring[0]?.id ?? null,
      latestId: this.nextId - 1,
    };
  }

  private copy(event: StoredServerEvent): StoredServerEvent {
    return {
      id: event.id,
      method: event.method,
      params: JSON.parse(JSON.stringify(event.params)) as Record<string, unknown>,
    };
  }
}
