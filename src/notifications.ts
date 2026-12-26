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
 */

import {
  validateProgressUpdate,
  type ProgressToken,
  type ProgressUpdate,
} from "./progress.js";

/** Notification methods this server can send. */
export type ServerNotificationMethod =
  | "notifications/progress"
  | "notifications/resources/updated"
  | "notifications/resources/list_changed"
  | "notifications/tools/list_changed"
  | "notifications/prompts/list_changed";

/** One server-initiated notification, before transport framing. */
export interface ServerNotification {
  method: ServerNotificationMethod;
  params: Record<string, unknown>;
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
}

export class NotificationHub {
  private readonly sink: NotificationSink | undefined;
  private readonly subscribedUris = new Set<string>();
  private clientReady = false;
  private sent = 0;
  private failed = 0;
  private suppressed = 0;
  private progressSent = 0;
  private readonly lastProgress = new Map<string, number>();

  constructor(sink?: NotificationSink) {
    this.sink = sink;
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
  notifyProgress(token: ProgressToken, update: ProgressUpdate): boolean {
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
      params: { progressToken: token, ...validated },
    });
    if (delivered) this.progressSent += 1;
    return delivered;
  }

  /** Forget a token's progress sequence once its request has ended. */
  finishProgress(token: ProgressToken): void {
    this.lastProgress.delete(`${typeof token}:${String(token)}`);
  }

  stats(): NotificationStats {
    return {
      subscriptions: this.subscribedUris.size,
      sent: this.sent,
      failed: this.failed,
      suppressed: this.suppressed,
      progress: this.progressSent,
    };
  }

  private deliver(notification: ServerNotification): boolean {
    if (this.sink === undefined) {
      this.suppressed += 1;
      return false;
    }
    try {
      this.sink(notification);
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
