import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import { NotificationHub, type ServerNotification } from "../src/notifications.js";
import {
  EventGapError,
  EventStoreConfigError,
  InvalidLastEventIdError,
  SessionEventStore,
  parseLastEventId,
} from "../src/event-store.js";

const KEY = "event-replay-test-key";

function initialize(server: McpServer): void {
  const raw = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    }),
  );
  assert.notEqual(raw, null);
}

test("event ids are monotonic and replay returns exactly the missed window", () => {
  const seen: ServerNotification[] = [];
  const hub = new NotificationHub((n) => seen.push(n));
  hub.setClientReady(true);
  hub.subscribe("task://task-1");
  assert.equal(hub.notifyListChanged("tools"), true);
  assert.equal(hub.notifyResourceUpdated("task://task-1"), true);
  assert.equal(hub.notifyLog("error", "tools/call", { event: "boom" }), true);

  assert.deepEqual(
    seen.map((n) => n.eventId),
    [1, 2, 3],
  );
  // From the beginning, from the middle (header string form), and
  // exactly at latest.
  assert.deepEqual(
    hub.replayAfter(0).map((e) => e.id),
    [1, 2, 3],
  );
  assert.deepEqual(
    hub.replayAfter("1").map((e) => e.method),
    ["notifications/resources/updated", "notifications/message"],
  );
  assert.deepEqual(hub.replayAfter(3), []);
  assert.deepEqual(hub.replayAfter("3"), []);
  assert.deepEqual(hub.eventStats(), {
    capacity: 256,
    retained: 3,
    recorded: 3,
    evicted: 0,
    oldestId: 1,
    latestId: 3,
  });
});

test("an evicted Last-Event-ID is a named EVENT_GAP, never a silent skip", () => {
  const hub = new NotificationHub(undefined, { eventStoreCapacity: 3 });
  hub.setClientReady(true);
  for (let i = 0; i < 5; i += 1) hub.notifyListChanged("resources");
  // Retained window is 3..5; ids 1-2 evicted and counted.
  assert.equal(hub.eventStats().evicted, 2);
  assert.equal(hub.eventStats().oldestId, 3);

  // The boundary that still proves continuity: last seen 2.
  assert.deepEqual(
    hub.replayAfter(2).map((e) => e.id),
    [3, 4, 5],
  );
  // One step older and continuity is unprovable.
  assert.throws(
    () => hub.replayAfter(1),
    (err: unknown) => {
      assert.ok(err instanceof EventGapError);
      assert.equal(err.code, "EVENT_GAP");
      assert.equal(err.requiresResync, true);
      assert.equal(err.requestedId, 1);
      assert.equal(err.oldestId, 3);
      assert.equal(err.latestId, 5);
      return true;
    },
  );
  assert.throws(() => hub.replayAfter(0), EventGapError);
});

test("future and malformed ids fail closed; empty store replays empty only from 0", () => {
  const store = new SessionEventStore();
  assert.deepEqual(store.replayAfter(0), []);
  assert.throws(() => store.replayAfter(1), EventGapError);
  store.append("notifications/tools/list_changed", {});
  assert.throws(() => store.replayAfter(2), EventGapError);
  for (const bad of [-1, 1.5, "abc", "01", "", null, undefined, {}, " 1"]) {
    assert.throws(() => parseLastEventId(bad), InvalidLastEventIdError, String(bad));
  }
  assert.equal(parseLastEventId("0"), 0);
  assert.equal(parseLastEventId(42), 42);
});

test("malformed capacity throws at construction", () => {
  for (const capacity of [0, -1, 1.5, 10001]) {
    assert.throws(() => new SessionEventStore({ capacity }), EventStoreConfigError);
    assert.throws(
      () => new McpServer({ apiKey: KEY, eventStoreCapacity: capacity }),
      EventStoreConfigError,
    );
  }
});

test("ineligible notifications are not events; sinkless ones are retained for replay", () => {
  const hub = new NotificationHub(undefined, { eventStoreCapacity: 10 });
  // Before initialize: suppressed, not stored.
  assert.equal(hub.notifyListChanged("tools"), false);
  // Unsubscribed URI: suppressed, not stored.
  assert.equal(hub.notifyResourceUpdated("task://nope"), false);
  // Below the log threshold: filtered, not stored.
  assert.equal(hub.notifyLog("debug", "x", {}), false);
  assert.equal(hub.eventStats().recorded, 0);

  // Eligible but no sink wired: suppressed for delivery, retained.
  hub.setClientReady(true);
  assert.equal(hub.notifyListChanged("tools"), false);
  assert.equal(hub.stats().suppressed, 3);
  assert.deepEqual(
    hub.replayAfter(0).map((e) => e.method),
    ["notifications/tools/list_changed"],
  );
});

test("progress and task-status notifications replay in delivery order", () => {
  const hub = new NotificationHub(() => {});
  hub.setClientReady(true);
  hub.notifyProgress("tok", { progress: 1, total: 2 });
  // Non-monotonic progress is suppressed and must not become an event.
  assert.equal(hub.notifyProgress("tok", { progress: 1, total: 2 }), false);
  hub.notifyProgress("tok", { progress: 2, total: 2 });
  const events = hub.replayAfter(0);
  assert.deepEqual(
    events.map((e) => [e.id, e.params.progress]),
    [
      [1, 1],
      [2, 2],
    ],
  );
  assert.equal(events[0]?.params.progressToken, "tok");
});

test("stored params are redacted copies; mutating a replay cannot corrupt the ring", () => {
  const hub = new NotificationHub(() => {});
  hub.notifyLog("error", "tools/call", {
    event: "auth_failed",
    apiKey: "super-secret-value",
    nested: { authorization: "Bearer abc", detail: "kept" },
  });
  const first = hub.replayAfter(0);
  const data = first[0]?.params.data as Record<string, unknown>;
  assert.equal(data.apiKey, "[redacted]");
  assert.deepEqual(data.nested, { authorization: "[redacted]", detail: "kept" });
  assert.ok(!JSON.stringify(first).includes("super-secret-value"));

  (first[0] as { params: Record<string, unknown> }).params.data = { event: "tampered" };
  const second = hub.replayAfter(0);
  assert.equal(
    (second[0]?.params.data as Record<string, unknown>).event,
    "auth_failed",
  );
});

test("server replay survives re-initialize and re-executes nothing", () => {
  const seen: ServerNotification[] = [];
  const server = new McpServer({
    apiKey: KEY,
    clientNotification: (n) => seen.push(n),
  });
  initialize(server);
  const created = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "task.create",
        apiKey: KEY,
        arguments: { title: "Replay me", amountCents: 100 },
      },
    }),
  );
  assert.notEqual(created, null);
  assert.ok(seen.length >= 1, "task creation announced a list change");
  const lastSeen = seen[seen.length - 1]?.eventId as number;
  const tasksBefore = server.engine.listTasks().length;
  const seenBefore = seen.length;

  // Reconnect: a fresh initialize clears subscriptions but the event
  // store persists, so the client can ask what it missed.
  initialize(server);
  assert.deepEqual(server.replayNotifications(lastSeen), []);
  const replayed = server.replayNotifications(0);
  assert.deepEqual(
    replayed.map((e) => e.id),
    seen.map((n) => n.eventId),
  );
  // Replay twice more: still no new notifications, no new tasks.
  server.replayNotifications(0);
  server.replayNotifications("0");
  assert.equal(seen.length, seenBefore);
  assert.equal(server.engine.listTasks().length, tasksBefore);
  assert.equal(server.notificationStats().events.latestId, lastSeen);
});
