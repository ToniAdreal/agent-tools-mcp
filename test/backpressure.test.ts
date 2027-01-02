import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QUEUE_WAIT_TIMEOUT_CODE,
  SERVER_OVERLOADED_CODE,
  McpServer,
} from "../src/server.js";
import {
  BackpressureError,
  BoundedInboundQueue,
  QUEUE_WAIT_CANCELLED,
  QUEUE_WAIT_TIMEOUT,
  SERVER_OVERLOADED,
  type BackpressureLease,
} from "../src/backpressure.js";

const KEY = "backpressure-test-key";

interface RpcResponse {
  result?: {
    task?: { taskId: string; status: string };
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    [key: string]: unknown;
  };
  error?: {
    code: number;
    message: string;
    data: { code: string; category?: string; retryAfterMs?: number; limit?: string };
  };
}

let nextId = 1;
function send(server: McpServer, method: string, params: unknown): RpcResponse {
  const raw = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }));
  assert.notEqual(raw, null);
  return JSON.parse(raw as string) as RpcResponse;
}

function callTool(
  server: McpServer,
  name: string,
  extra: Record<string, unknown> = {},
): RpcResponse {
  return send(server, "tools/call", { name, apiKey: KEY, arguments: {}, ...extra });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A server with one gated async tool whose runs the test controls. */
function gatedServer(backpressure: ConstructorParameters<typeof McpServer>[0]) {
  const gate = deferred();
  const runs: string[] = [];
  const server = new McpServer({ apiKey: KEY, rateLimit: false, ...backpressure });
  server.registerTool(
    {
      name: "slow.tool",
      description: "gated",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async (args) => {
      runs.push(String(args.label ?? "run"));
      await gate.promise;
      return { label: String(args.label ?? "run") };
    },
  );
  server.registerTool(
    { name: "fast.tool", description: "sync", inputSchema: { type: "object" } },
    () => {
      runs.push("fast");
      return { ok: true };
    },
  );
  return { server, gate, runs };
}

function taskCall(server: McpServer, label: string, extra: Record<string, unknown> = {}): RpcResponse {
  return send(server, "tools/call", {
    name: "slow.tool",
    apiKey: KEY,
    arguments: { label },
    task: {},
    ...extra,
  });
}

function taskStatus(server: McpServer, taskId: string): string {
  const res = send(server, "tasks/get", { taskId, apiKey: KEY });
  return String(res.result?.status);
}

// ---------- queue unit behaviour ----------

test("malformed queue configuration fails closed at construction", () => {
  for (const options of [
    { maxInFlight: 0 },
    { maxInFlight: 1.5 },
    { maxInFlightPerTool: -1 },
    { maxInFlightPerPrincipal: Number.NaN },
    { maxQueueLength: -1 },
    { queueWaitTimeoutMs: 0 },
    { retryAfterMs: 0 },
    { maxInFlight: 10001 },
    { nonsense: 1 } as never,
  ]) {
    assert.throws(
      () => new BoundedInboundQueue(options),
      (err: unknown) =>
        err instanceof BackpressureError && err.code === "BACKPRESSURE_INVALID_CONFIG",
      JSON.stringify(options),
    );
  }
});

test("global saturation fails fast by name and release is idempotent", () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 1, retryAfterMs: 250 });
  const first = queue.admit("a.tool", "p1", { wait: false });
  assert.equal(first.kind, "acquired");
  const refused = queue.admit("b.tool", "p2", { wait: false });
  assert.deepEqual(refused, {
    kind: "rejected",
    code: SERVER_OVERLOADED,
    limit: "global",
    retryAfterMs: 250,
  });
  assert.equal(queue.stats().rejectedOverloaded, 1);
  if (first.kind !== "acquired") assert.fail("expected lease");
  assert.equal(first.lease.release(), true);
  assert.equal(first.lease.release(), false);
  assert.equal(queue.stats().inFlight, 0);
  assert.equal(queue.admit("b.tool", "p2", { wait: false }).kind, "acquired");
});

test("per-tool cap saturates one tool without blocking another", () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 10, maxInFlightPerTool: 1 });
  assert.equal(queue.admit("hot.tool", "p1", { wait: false }).kind, "acquired");
  const refused = queue.admit("hot.tool", "p2", { wait: false });
  assert.equal(refused.kind, "rejected");
  if (refused.kind === "rejected") assert.equal(refused.limit, "per_tool");
  assert.equal(queue.admit("cold.tool", "p2", { wait: false }).kind, "acquired");
});

test("per-principal cap stops one caller occupying every slot", () => {
  const queue = new BoundedInboundQueue({
    maxInFlight: 10,
    maxInFlightPerTool: 10,
    maxInFlightPerPrincipal: 2,
  });
  assert.equal(queue.admit("a.tool", "greedy", { wait: false }).kind, "acquired");
  assert.equal(queue.admit("b.tool", "greedy", { wait: false }).kind, "acquired");
  const refused = queue.admit("c.tool", "greedy", { wait: false });
  assert.equal(refused.kind, "rejected");
  if (refused.kind === "rejected") assert.equal(refused.limit, "per_principal");
  // Another principal is unaffected by the greedy caller's saturation.
  assert.equal(queue.admit("c.tool", "other", { wait: false }).kind, "acquired");
  assert.equal(queue.stats().principalsInFlight, 2);
  assert.ok(!JSON.stringify(queue.stats()).includes("greedy"));
});

test("queued waiters promote in arrival order as slots free", async () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 1, maxQueueLength: 4 });
  const first = queue.admit("a.tool", "p1");
  const second = queue.admit("a.tool", "p2");
  const third = queue.admit("a.tool", "p3");
  assert.equal(first.kind, "acquired");
  assert.equal(second.kind, "queued");
  assert.equal(third.kind, "queued");
  if (second.kind === "queued") assert.equal(second.position, 1);
  if (third.kind === "queued") assert.equal(third.position, 2);
  assert.equal(queue.stats().peakQueued, 2);

  if (first.kind !== "acquired" || second.kind !== "queued" || third.kind !== "queued") {
    assert.fail("unexpected admissions");
  }
  first.lease.release();
  const secondLease: BackpressureLease = await second.lease;
  assert.equal(queue.stats().queued, 1);
  assert.equal(queue.stats().promoted, 1);
  secondLease.release();
  const thirdLease = await third.lease;
  thirdLease.release();
  assert.equal(queue.stats().inFlight, 0);
  assert.equal(queue.stats().admitted, 3);
});

test("a full waiting room refuses by name instead of growing", () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 1, maxQueueLength: 1 });
  assert.equal(queue.admit("a.tool", "p1").kind, "acquired");
  assert.equal(queue.admit("a.tool", "p2").kind, "queued");
  const refused = queue.admit("a.tool", "p3");
  assert.equal(refused.kind, "rejected");
  if (refused.kind === "rejected") assert.equal(refused.limit, "queue_full");
  assert.equal(queue.stats().queued, 1);
});

test("queue length zero means never wait", () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 1, maxQueueLength: 0 });
  assert.equal(queue.admit("a.tool", "p1").kind, "acquired");
  const refused = queue.admit("a.tool", "p2");
  assert.equal(refused.kind, "rejected");
  if (refused.kind === "rejected") assert.equal(refused.limit, "queue_full");
});

test("wait timeout rejects by name and frees the waiting position", async () => {
  const queue = new BoundedInboundQueue({
    maxInFlight: 1,
    maxQueueLength: 1,
    queueWaitTimeoutMs: 20,
    retryAfterMs: 99,
  });
  const first = queue.admit("a.tool", "p1");
  const waiting = queue.admit("a.tool", "p2");
  assert.equal(waiting.kind, "queued");
  if (waiting.kind !== "queued" || first.kind !== "acquired") assert.fail("shape");
  await assert.rejects(waiting.lease, (err: unknown) => {
    assert.ok(err instanceof BackpressureError);
    assert.equal(err.code, QUEUE_WAIT_TIMEOUT);
    assert.equal(err.retryAfterMs, 99);
    return true;
  });
  assert.equal(queue.stats().waitTimeouts, 1);
  assert.equal(queue.stats().queued, 0);
  // The freed position admits the next waiter; it is not leaked.
  const next = queue.admit("a.tool", "p3");
  assert.equal(next.kind, "queued");
  first.lease.release();
  if (next.kind === "queued") (await next.lease).release();
});

test("cancelling a waiter releases its position immediately", async () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 1, maxQueueLength: 1 });
  const first = queue.admit("a.tool", "p1");
  const controller = new AbortController();
  const waiting = queue.admit("a.tool", "p2", { signal: controller.signal });
  assert.equal(waiting.kind, "queued");
  if (waiting.kind !== "queued" || first.kind !== "acquired") assert.fail("shape");
  controller.abort();
  await assert.rejects(waiting.lease, (err: unknown) => {
    assert.ok(err instanceof BackpressureError);
    assert.equal(err.code, QUEUE_WAIT_CANCELLED);
    return true;
  });
  assert.equal(queue.stats().cancelledWaiters, 1);
  assert.equal(queue.stats().queued, 0);
  const next = queue.admit("a.tool", "p3");
  assert.equal(next.kind, "queued");
  first.lease.release();
  if (next.kind === "queued") (await next.lease).release();
});

test("a capped head waiter does not head-of-line-block other tools", async () => {
  const queue = new BoundedInboundQueue({
    maxInFlight: 2,
    maxInFlightPerTool: 1,
    maxInFlightPerPrincipal: 10,
  });
  const hot = queue.admit("hot.tool", "p1");
  const other = queue.admit("other.tool", "p2");
  const hotWaiter = queue.admit("hot.tool", "p3");
  const coldWaiter = queue.admit("cold.tool", "p4");
  assert.equal(hotWaiter.kind, "queued");
  assert.equal(coldWaiter.kind, "queued");
  if (
    hot.kind !== "acquired" ||
    other.kind !== "acquired" ||
    hotWaiter.kind !== "queued" ||
    coldWaiter.kind !== "queued"
  ) {
    assert.fail("shape");
  }
  other.lease.release();
  // hot.tool is still at its per-tool cap, so its waiter stays, but
  // cold.tool behind it is promoted into the freed global slot.
  const coldLease = await coldWaiter.lease;
  assert.equal(queue.stats().queued, 1);
  hot.lease.release();
  const hotLease = await hotWaiter.lease;
  coldLease.release();
  hotLease.release();
});

test("new arrivals never jump a non-empty queue", () => {
  const queue = new BoundedInboundQueue({ maxInFlight: 5, maxInFlightPerTool: 1 });
  assert.equal(queue.admit("hot.tool", "p1").kind, "acquired");
  assert.equal(queue.admit("hot.tool", "p2").kind, "queued");
  // cold.tool would fit every cap, but a waiter is already ahead.
  const refused = queue.admit("cold.tool", "p3", { wait: false });
  assert.equal(refused.kind, "rejected");
  if (refused.kind === "rejected") assert.equal(refused.limit, "queue_ahead");
});

test("invalid admission labels and pre-aborted signals fail closed", () => {
  const queue = new BoundedInboundQueue();
  assert.throws(() => queue.admit("", "p1"), BackpressureError);
  assert.throws(() => queue.admit("a.tool", ""), BackpressureError);
  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () => queue.admit("a.tool", "p1", { signal: controller.signal }),
    (err: unknown) => err instanceof BackpressureError && err.code === QUEUE_WAIT_CANCELLED,
  );
  assert.equal(queue.stats().inFlight, 0);
});

// ---------- server integration ----------

test("defaults bound concurrency and backpressure can be disabled", () => {
  const server = new McpServer({ apiKey: KEY });
  const stats = server.backpressureStats();
  assert.equal(stats?.maxInFlight, 64);
  assert.equal(stats?.maxQueueLength, 128);
  assert.equal(stats?.inFlight, 0);
  const disabled = new McpServer({ apiKey: KEY, backpressure: false });
  assert.equal(disabled.backpressureStats(), null);
  assert.ok(!disabled.exportMetricsPrometheus().includes("mcp_backpressure"));
});

test("synchronous call fails fast while a task holds the only slot", async () => {
  const { server, gate, runs } = gatedServer({
    backpressure: { maxInFlight: 1, retryAfterMs: 321 },
  });
  const task = taskCall(server, "occupier");
  const taskId = task.result?.task?.taskId as string;
  await waitFor(() => runs.includes("occupier"), "occupier handler");

  const refused = callTool(server, "fast.tool");
  assert.equal(refused.error?.code, SERVER_OVERLOADED_CODE);
  assert.equal(refused.error?.data.code, SERVER_OVERLOADED);
  assert.equal(refused.error?.data.category, "RATE_LIMITED");
  assert.equal(refused.error?.data.limit, "global");
  assert.equal(refused.error?.data.retryAfterMs, 321);
  assert.ok(!runs.includes("fast"), "refused handler must not run");
  const audit = server.auditEntries().at(-1);
  assert.equal(audit?.outcome, "RATE_LIMITED");
  assert.equal(audit?.errorCode, SERVER_OVERLOADED);

  gate.resolve();
  await waitFor(() => taskStatus(server, taskId) === "completed", "task completion");
  const after = callTool(server, "fast.tool");
  assert.equal(after.result?.isError, false);
  assert.equal(server.backpressureStats()?.inFlight, 0);
  assert.equal(server.backpressureStats()?.rejectedOverloaded, 1);
});

test("queued task waits for promotion and then runs", async () => {
  const { server, gate, runs } = gatedServer({
    backpressure: { maxInFlight: 1, maxQueueLength: 2, queueWaitTimeoutMs: 5000 },
  });
  const first = taskCall(server, "first");
  await waitFor(() => runs.includes("first"), "first handler");
  const second = taskCall(server, "second");
  const secondId = second.result?.task?.taskId as string;
  assert.equal(second.result?.task?.status, "working");
  assert.equal(server.backpressureStats()?.queued, 1);
  assert.ok(!runs.includes("second"), "queued handler must not run early");

  gate.resolve();
  await waitFor(() => taskStatus(server, secondId) === "completed", "second completion");
  assert.deepEqual(runs, ["first", "second"]);
  const result = send(server, "tasks/result", { taskId: secondId, apiKey: KEY });
  assert.equal(result.result?.structuredContent?.label, "second");
  assert.equal(server.backpressureStats()?.promoted, 1);
  void first;
});

test("queued task wait timeout settles named and never runs the handler", async () => {
  const { server, gate, runs } = gatedServer({
    backpressure: { maxInFlight: 1, maxQueueLength: 2, queueWaitTimeoutMs: 30 },
  });
  const first = taskCall(server, "occupier");
  await waitFor(() => runs.includes("occupier"), "occupier handler");
  const second = taskCall(server, "starved");
  const secondId = second.result?.task?.taskId as string;

  await waitFor(() => taskStatus(server, secondId) === "failed", "wait timeout settle");
  assert.ok(!runs.includes("starved"), "timed-out handler must never run");
  const result = send(server, "tasks/result", { taskId: secondId, apiKey: KEY });
  assert.equal(result.error?.code, QUEUE_WAIT_TIMEOUT_CODE);
  assert.equal(result.error?.data.code, QUEUE_WAIT_TIMEOUT);
  assert.equal(result.error?.data.category, "RATE_LIMITED");
  assert.equal(server.backpressureStats()?.waitTimeouts, 1);
  assert.equal(server.backpressureStats()?.queued, 0);
  const audit = server
    .auditEntries()
    .find((entry) => entry.errorCode === QUEUE_WAIT_TIMEOUT);
  assert.equal(audit?.outcome, "RATE_LIMITED");

  gate.resolve();
  await waitFor(
    () => taskStatus(server, first.result?.task?.taskId as string) === "completed",
    "occupier completion",
  );
});

test("cancelling a queued task frees its position for the next caller", async () => {
  const { server, gate, runs } = gatedServer({
    backpressure: { maxInFlight: 1, maxQueueLength: 1, queueWaitTimeoutMs: 5000 },
  });
  taskCall(server, "occupier");
  await waitFor(() => runs.includes("occupier"), "occupier handler");
  const queued = taskCall(server, "cancelled-waiter");
  const queuedId = queued.result?.task?.taskId as string;
  assert.equal(server.backpressureStats()?.queued, 1);

  const cancelled = send(server, "tasks/cancel", { taskId: queuedId, apiKey: KEY });
  assert.equal(cancelled.result?.status, "cancelled");
  await waitFor(() => server.backpressureStats()?.queued === 0, "position release");
  assert.equal(server.backpressureStats()?.cancelledWaiters, 1);

  const next = taskCall(server, "next");
  assert.equal(next.error, undefined, "freed position must admit the next task");
  gate.resolve();
  await waitFor(
    () => taskStatus(server, next.result?.task?.taskId as string) === "completed",
    "next completion",
  );
  assert.ok(!runs.includes("cancelled-waiter"));
  assert.ok(runs.includes("next"));
});

test("queue-full task admission refuses before any handle and releases the idempotency key", async () => {
  const { server, gate, runs } = gatedServer({
    backpressure: { maxInFlight: 1, maxQueueLength: 0, retryAfterMs: 123 },
  });
  const first = taskCall(server, "occupier");
  await waitFor(() => runs.includes("occupier"), "occupier handler");

  const refused = taskCall(server, "refused", {
    _meta: { idempotencyKey: "overload-key-1" },
  });
  assert.equal(refused.error?.code, SERVER_OVERLOADED_CODE);
  assert.equal(refused.error?.data.limit, "queue_full");
  assert.equal(refused.result, undefined, "no task handle is issued on refusal");
  assert.ok(!runs.includes("refused"));

  gate.resolve();
  await waitFor(
    () => taskStatus(server, first.result?.task?.taskId as string) === "completed",
    "occupier completion",
  );
  // The same key executes now: the refusal released its reservation
  // instead of poisoning it as in-flight or reused.
  const retry = taskCall(server, "refused", {
    _meta: { idempotencyKey: "overload-key-1" },
  });
  assert.equal(retry.error, undefined);
  await waitFor(
    () => taskStatus(server, retry.result?.task?.taskId as string) === "completed",
    "retry completion",
  );
  assert.ok(runs.includes("refused"));
});

test("queue depth and refusals appear in Prometheus exposition", async () => {
  const { server, gate, runs } = gatedServer({
    backpressure: { maxInFlight: 1, maxQueueLength: 2 },
  });
  taskCall(server, "occupier");
  await waitFor(() => runs.includes("occupier"), "occupier handler");
  taskCall(server, "queued");
  callTool(server, "fast.tool"); // refused: queue ahead
  const text = server.exportMetricsPrometheus();
  assert.match(text, /mcp_backpressure_in_flight 1/);
  assert.match(text, /mcp_backpressure_queued 1/);
  assert.match(text, /mcp_backpressure_rejected_total 1/);
  assert.match(text, /mcp_backpressure_wait_timeouts_total 0/);
  gate.resolve();
  await waitFor(() => server.backpressureStats()?.inFlight === 0, "drain");
});
