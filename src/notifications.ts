/**
 * Server-initiated MCP notifications: resource subscriptions and
 * list-changed announcements.
 *
 * The server speaks to one client per process. A client subscribes to
 * concrete resource URIs (`resources/subscribe`); when a subscribed
 * resource changes, the server sends `notifications/resources/updated`
 * carrying only the URI — the client re-reads the resource through the
 * normal guarded path, so a notification never carries engine data and
 * grants nothing. When a registry's membership changes (a task is
 * created, a tool or prompt is registered or unregistered by the
 * embedder), the server sends the matching
 * `notifications/<surface>/list_changed`.
 *
 * Delivery goes through one injected sink (the stdio entry point wires
 * it to the same newline channel; in-process embedders inject their
 * own). Without a sink there is nowhere to deliver, so the server
 * advertises `subscribe: false, listChanged: false` and rejects
 * subscribe calls fail-closed — capability advertisement always
 * matches what the process can actually do.
 *
 * A sink that throws never blocks or rolls back the change that
 * triggered the notification: the failure is counted in the stats and
 * the change stands. List-changed notifications are only sent after
 * `initialize` (the client has declared its session); earlier ones
 * are suppressed and counted, because a client that has not
 * initialized has not declared it is listening. Resource-updated
 * notifications need no such gate: subscribing is itself the
 * declaration.
 *
 * Subscriptions are in-process state: they die with the process and
 * are cleared by a fresh `initialize`, which starts a new session.
 *
 * Progress notifications (`notifications/progress`, see
 * `progress.ts`) ride the same sink. The hub enforces the MCP
 * monotonicity rule per progress token: an update whose `progress`
 * does not exceed the last value sent for that token is suppressed
 * and counted, never put on the wire. `finishProgress` forgets a
 * token when its request ends, so a later request may reuse it.
 *
 * Log records (`notifications/message`, see `logging.ts`) ride the
 * same sink too. The hub holds the session's severity threshold
 * (set by `logging/setLevel`, default `info`, reset by a fresh
 * `initialize`): a record below the threshold is filtered and
 * counted, never put on the wire, so a client that asked for
 * warnings only can verify it was not spammed with debug output.
 *
 * Every eligible notification is also sequenced into a bounded
 * session event store (see `event-store.ts`) before delivery is
 * attempted, so a reconnecting client can replay what it missed
 * from its `Last-Event-ID` — including notifications generated
 * while no sink was wired. Notifications that were never eligible
 * (unsubscribed URI, list change before `initialize`, filtered log
 * record, non-monotonic progress) are not events and are not
 * stored. The store survives a fresh `initialize` in the same
 * process; replay is read-only and never re-delivers through the
 * sink or re-executes anything.
 *
 * Task status transitions (`notifications/tasks/status`, see
 * `tasks.ts`) ride the same sink: when a long-running task reaches
 * a terminal state the hub pushes the full task object, so a
 * connected client need not poll. Without a sink the announcement
 * is suppressed and counted and polling `tasks/get` still works —
 * the notification is a courtesy, the registry is the truth.
 */

import {
  validateProgressUpdate,
  type ProgressToken,
  type ProgressUpdate,
} from "./progress.js";
import type { McpTask } from "./tasks.js";
import {
  SessionEventStore,
  type EventStoreStats,
  type StoredServerEvent,
} from "./event-store.js";
import {
  DEFAULT_LOG_LEVEL,
  logSeverity,
  validateLogMessage,
  type LogLevel,
} from "./logging.js";

/** Notification methods this server can send. */
export type ServerNotificationMethod =
  | "notifications/tasks/status"
  | "notifications/message"
  | "notifications/progress"
  | "notifications/resources/updated"
  | "notifications/resources/list_changed"
  | "notifications/tools/list_changed"
  | "notifications/prompts/list_changed";

/** One server-initiated notification, before transport framing. */
export interface ServerNotification {
  method: ServerNotificationMethod;
  params: Record<string, unknown>;
  /**
   * Monotonic session event id assigned by the hub (the value a
   * streamable-HTTP transport would frame as the SSE `id:` field
   * and a reconnecting client reports back as `Last-Event-ID`).
   */
  eventId: number;
}

/**
 * Transport sink for server-initiated notifications. Receives one
 * notification at a time; throwing marks that delivery failed (and is
 * counted) but never propagates into the triggering operation.
 */
export type NotificationSink = (notification: ServerNotification) => void;

/** Registry surfaces that can announce list changes. */
export type ListChangedSurface = "tools" | "resources" | "prompts";

const LIST_CHANGED_METHOD: Record<ListChangedSurface, ServerNotificationMethod> = {
  tools: "notifications/tools/list_changed",
  resources: "notifications/resources/list_changed",
  prompts: "notifications/prompts/list_changed",
};

/** Delivery counters, so silent notification loss is observable. */
export interface NotificationStats {
  /** Concrete resource URIs currently subscribed. */
  subscriptions: number;
  /** Notifications handed to the sink without it throwing. */
  sent: number;
  /** Notifications whose sink threw; the triggering change still stood. */
  failed: number;
  /**
   * Notifications not sent: no sink wired, a resource update for an
   * unsubscribed URI, or a list change before `initialize`.
   */
  suppressed: number;
  /** Progress notifications handed to the sink without it throwing. */
  progress: number;
  /** Current log severity threshold for this session. */
  logLevel: LogLevel;
  /** Log records handed to the sink without it throwing. */
  logSent: number;
  /** Log records withheld for falling below the threshold. */
  logFiltered: number;
  /** Task status notifications handed to the sink without it throwing. */
  taskStatus: number;
  /** Session event store counters (retained / evicted / id window). */
  events: EventStoreStats;
}

/** Hub wiring beyond the sink. */
export interface NotificationHubOptions {
  /** Event-store ring capacity. Default 256. */
  eventStoreCapacity?: number;
}

export class NotificationHub {
  private readonly sink: NotificationSink | undefined;
  private readonly eventStore: SessionEventStore;
  private readonly subscribedUris = new Set<string>();
  private clientReady = false;
  private sent = 0;
  private failed = 0;
  private suppressed = 0;
  private progressSent = 0;
  private readonly lastProgress = new Map<string, number>();
  private logThreshold: LogLevel = DEFAULT_LOG_LEVEL;
  private logSent = 0;
  private logFiltered = 0;
  private taskStatusSent = 0;

  constructor(sink?: NotificationSink, options: NotificationHubOptions = {}) {
    this.sink = sink;
    this.eventStore = new SessionEventStore(
      options.eventStoreCapacity !== undefined
        ? { capacity: options.eventStoreCapacity }
        : {},
    );
  }

  /**
   * Replay retained events after a reconnecting client's
   * `Last-Event-ID` (number, or the header string). Throws
   * `EventGapError` (`EVENT_GAP`, full resync required) when the
   * id was evicted or is ahead of this store, and
   * `InvalidLastEventIdError` for a malformed id. Read-only: no
   * sink delivery, no tool execution, no response re-send.
   */
  replayAfter(lastEventId: unknown): StoredServerEvent[] {
    return this.eventStore.replayAfter(lastEventId);
  }

  /** Event-store counters (retained / recorded / evicted / window). */
  eventStats(): EventStoreStats {
    return this.eventStore.stats();
  }

  /** True when a transport sink is wired, so delivery is possible at all. */
  get transportWired(): boolean {
    return this.sink !== undefined;
  }

  /** Mark the client session initialized (list-changed may flow) or reset it. */
  setClientReady(ready: boolean): void {
    this.clientReady = ready;
  }

  /** Subscribe to one concrete resource URI. Returns true when newly added. */
  subscribe(uri: string): boolean {
    if (this.subscribedUris.has(uri)) return false;
    this.subscribedUris.add(uri);
    return true;
  }

  /** Drop one subscription. Returns true when one was present. */
  unsubscribe(uri: string): boolean {
    return this.subscribedUris.delete(uri);
  }

  isSubscribed(uri: string): boolean {
    return this.subscribedUris.has(uri);
  }

  /** Subscribed URIs, sorted, as a defensive copy. */
  subscriptions(): string[] {
    return [...this.subscribedUris].sort();
  }

  /** Drop every subscription (a fresh `initialize` starts a new session). */
  clearSubscriptions(): void {
    this.subscribedUris.clear();
  }

  /**
   * Announce that one resource changed. Delivered only when the URI
   * is subscribed — an unsubscribed resource's changes are never
   * pushed. Returns true when the sink accepted the notification.
   */
  notifyResourceUpdated(uri: string): boolean {
    if (!this.subscribedUris.has(uri)) {
      this.suppressed += 1;
      return false;
    }
    return this.deliver({ method: "notifications/resources/updated", params: { uri } });
  }

  /**
   * Announce that a registry's membership changed. Delivered only
   * after `initialize`; before that the client has not declared it
   * is listening, so the announcement is suppressed and counted.
   */
  notifyListChanged(surface: ListChangedSurface): boolean {
    if (!this.clientReady) {
      this.suppressed += 1;
      return false;
    }
    return this.deliver({ method: LIST_CHANGED_METHOD[surface], params: {} });
  }

  /**
   * Report progress for one client-supplied token. The update is
   * validated first (a malformed update throws
   * `ProgressValidationError` — embedder misuse should be loud);
   * a well-formed update that does not increase past the last
   * value for this token is suppressed and counted instead of
   * breaking the monotonicity rule on the wire. Returns true when
   * the sink accepted the notification.
   */
  notifyProgress(
    token: ProgressToken,
    update: ProgressUpdate,
    meta?: Record<string, unknown>,
  ): boolean {
    const validated = validateProgressUpdate(update);
    const key = `${typeof token}:${String(token)}`;
    const last = this.lastProgress.get(key);
    if (last !== undefined && validated.progress <= last) {
      this.suppressed += 1;
      return false;
    }
    // Record before delivery: the sequence is enforced even when
    // the sink throws, so a retry cannot go backwards.
    this.lastProgress.set(key, validated.progress);
    const delivered = this.deliver({
      method: "notifications/progress",
      params: {
        progressToken: token,
        ...validated,
        ...(meta !== undefined ? { _meta: meta } : {}),
      },
    });
    if (delivered) this.progressSent += 1;
    return delivered;
  }

  /** Forget a token's progress sequence once its request has ended. */
  finishProgress(token: ProgressToken): void {
    this.lastProgress.delete(`${typeof token}:${String(token)}`);
  }

  /** The session's current log severity threshold. */
  get logLevel(): LogLevel {
    return this.logThreshold;
  }

  /** Set the log severity threshold (`logging/setLevel`). */
  setLogLevel(level: LogLevel): void {
    this.logThreshold = level;
  }

  /** Reset the threshold to the default (a fresh `initialize` is a new session). */
  resetLogLevel(): void {
    this.logThreshold = DEFAULT_LOG_LEVEL;
  }

  /**
   * Emit one log record as `notifications/message`. The record is
   * validated first (a malformed record throws
   * `LogValidationError` — embedder misuse should be loud); a
   * well-formed record below the session threshold is filtered
   * and counted instead of reaching the wire. Returns true when
   * the sink accepted the notification.
   */
  notifyLog(
    level: LogLevel,
    logger: string,
    data: unknown,
    meta?: Record<string, unknown>,
  ): boolean {
    const validated = validateLogMessage(level, logger, data);
    if (logSeverity(validated.level) < logSeverity(this.logThreshold)) {
      this.logFiltered += 1;
      return false;
    }
    const delivered = this.deliver({
      method: "notifications/message",
      params: {
        level: validated.level,
        logger: validated.logger,
        data: validated.data,
        ...(meta !== undefined ? { _meta: meta } : {}),
      },
    });
    if (delivered) this.logSent += 1;
    return delivered;
  }

  /**
   * Announce a long-running task's status transition with the full
   * task object. Returns true when the sink accepted it; without a
   * sink it is suppressed and counted (polling still works).
   */
  notifyTaskStatus(task: McpTask): boolean {
    const delivered = this.deliver({
      method: "notifications/tasks/status",
      params: { ...task },
    });
    if (delivered) this.taskStatusSent += 1;
    return delivered;
  }

  stats(): NotificationStats {
    return {
      subscriptions: this.subscribedUris.size,
      sent: this.sent,
      failed: this.failed,
      suppressed: this.suppressed,
      progress: this.progressSent,
      logLevel: this.logThreshold,
      logSent: this.logSent,
      logFiltered: this.logFiltered,
      taskStatus: this.taskStatusSent,
      events: this.eventStore.stats(),
    };
  }

  private deliver(notification: Omit<ServerNotification, "eventId">): boolean {
    // Sequence first: an eligible notification is an event even
    // when no sink is wired or the sink throws, so a reconnecting
    // client can replay exactly what it missed. Stored params are
    // redacted copies; the sink gets the same redacted params.
    const stored = this.eventStore.append(notification.method, notification.params);
    if (this.sink === undefined) {
      this.suppressed += 1;
      return false;
    }
    try {
      this.sink({ method: notification.method, params: stored.params, eventId: stored.id });
      this.sent += 1;
      return true;
    } catch {
      // Delivery failure is counted, never propagated: the change
      // that triggered the notification stands either way.
      this.failed += 1;
      return false;
    }
  }
}
