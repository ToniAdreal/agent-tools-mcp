import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IDEMPOTENCY_IN_FLIGHT_CODE,
  IDEMPOTENCY_KEY_REUSE_CODE,
  IDEMPOTENCY_STORE_FULL_CODE,
  McpServer,
  type McpServerOptions,
} from "../src/server.js";
import {
  IDEMPOTENCY_IN_FLIGHT,
  IDEMPOTENCY_KEY_REUSE,
  IDEMPOTENCY_STORE_FULL,
  INVALID_IDEMPOTENCY_KEY,
  IdempotencyStore,
  fingerprintIdempotencyKey,
  parseIdempotencyKey,
} from "../src/idempotency.js";

const KEY = "idempotency-test-key";

interface RpcResponse {
  result?: {
    task?: { taskId: string; status: string };
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    _meta?: Record<string, unknown>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data: { code: string; category?: string } };
}

let nextId = 1;
function send(
  server: McpServer,
  method: string,
  params: unknown,
  authorization?: string,
): RpcResponse {
  const raw = server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    authorization !== undefined ? { authorization } : undefined,
  );
  assert.notEqual(raw, null);
  return JSON.parse(raw as string) as RpcResponse;
}

function call(
  server: McpServer,
  name: string,
  args: unknown,
  meta?: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): RpcResponse {
  return send(server, "tools/call", {
    name,
    apiKey: KEY,
    arguments: args,
    ...(meta !== undefined ? { _meta: meta } : {}),
    ...extra,
  });
}

function harness(options: McpServerOptions = {}): McpServer {
  return new McpServer({ apiKey: KEY, rateLimit: false, ...options });
}

test("parseIdempotencyKey accepts identifiers and rejects malformed keys", () => {
  assert.deepEqual(parseIdempotencyKey({}), {});
  assert.deepEqual(parseIdempotencyKey({ _meta: { progressToken: "x" } }), {});
  assert.deepEqual(
    parseIdempotencyKey({ _meta: { idempotencyKey: "550e8400-e29b-41d4-a716-446655440000" } }),
    { key: "550e8400-e29b-41d4-a716-446655440000" },
  );
  for (const bad of ["", "has space", "-leading", "a".repeat(129), "key/with/slash", 42, null]) {
    const parsed = parseIdempotencyKey({ _meta: { idempotencyKey: bad } });
    assert.ok("error" in parsed, String(bad));
  }
  assert.match(fingerprintIdempotencyKey("op-1"), /^sha256:[0-9a-f]{16}$/);
});

test("store: TTL expires exactly at the deadline, in-flight never expires", () => {
  let nowMs = 1_000_000;
  const store = new IdempotencyStore({ now: () => nowMs, ttlMs: 1000, maxKeys: 10 });
  const first = store.begin("scope", "k1", "fp1");
  assert.equal(first.kind, "execute");
  if (first.kind !== "execute") return;
  // In-flight past the TTL: still in flight, never expired under the handler.
  nowMs += 5000;
  assert.equal(store.begin("scope", "k1", "fp1").kind, "in_flight");
  assert.equal(store.complete("scope", "k1", first.reservationId, { n: 1 }), true);
  nowMs += 999;
  const replay = store.begin("scope", "k1", "fp1");
  assert.equal(replay.kind, "replay");
  nowMs += 1; // exactly at the deadline: expired
  const again = store.begin("scope", "k1", "fp1");
  assert.equal(again.kind, "execute");
  if (again.kind === "execute") assert.equal(again.expiredPrior, true);
  assert.equal(store.stats().expired, 1);
});

test("store: capacity evicts oldest completed, full of in-flight refuses", () => {
  const store = new IdempotencyStore({ ttlMs: 60_000, maxKeys: 2 });
  for (const key of ["a", "b"]) {
    const decision = store.begin("s", key, `fp-${key}`);
    assert.equal(decision.kind, "execute");
    if (decision.kind === "execute") {
      assert.equal(store.complete("s", key, decision.reservationId, { key }), true);
    }
  }
  const third = store.begin("s", "c", "fp-c");
  assert.equal(third.kind, "execute");
  if (third.kind === "execute") assert.equal(third.evicted, 1);
  assert.equal(store.stats().evicted, 1);
  // "a" was evicted: it executes again instead of replaying.
  assert.equal(store.begin("s", "a", "fp-a").kind, "execute");

  const full = new IdempotencyStore({ ttlMs: 60_000, maxKeys: 1 });
  assert.equal(full.begin("s", "x", "fp").kind, "execute");
  assert.equal(full.begin("s", "y", "fp").kind, "store_full");
  assert.equal(full.stats().storeFullRejected, 1);
});

test("store: a stale reservation cannot complete over a newer attempt", () => {
  const store = new IdempotencyStore({ ttlMs: 60_000, maxKeys: 10 });
  const first = store.begin("s", "k", "fp");
  assert.equal(first.kind, "execute");
  if (first.kind !== "execute") return;
  assert.equal(store.release("s", "k", first.reservationId), true);
  const second = store.begin("s", "k", "fp");
  assert.equal(second.kind, "execute");
  if (second.kind !== "execute") return;
  assert.equal(store.complete("s", "k", first.reservationId, { stale: true }), false);
  assert.equal(store.complete("s", "k", second.reservationId, { fresh: true }), true);
  const replay = store.begin("s", "k", "fp");
  assert.equal(replay.kind, "replay");
  if (replay.kind === "replay") assert.deepEqual(replay.payload, { fresh: true });
});

test("same key and arguments replay the recorded result without re-executing", () => {
  const server = harness();
  const meta = { idempotencyKey: "create-1" };
  const first = call(server, "task.create", { title: "Ship it", amountCents: 500 }, meta);
  const retry = call(server, "task.create", { title: "Ship it", amountCents: 500 }, meta);
  assert.equal(first.result?.structuredContent?.id, "task-1");
  assert.equal(retry.result?.structuredContent?.id, "task-1");
  assert.equal(server.engine.taskCount(), 1);
  assert.equal(first.result?._meta?.idempotencyReplayed, false);
  assert.equal(retry.result?._meta?.idempotencyReplayed, true);
  assert.equal(
    retry.result?._meta?.idempotencyKeyFingerprint,
    fingerprintIdempotencyKey("create-1"),
  );
  const audit = server.auditEntries();
  assert.deepEqual(
    audit.map((entry) => entry.idempotencyStatus),
    ["executed", "replayed"],
  );
  // The raw key never enters the audit log.
  assert.ok(!JSON.stringify(audit).includes("create-1"));
  assert.equal(server.idempotencyStats().replayed, 1);
});

test("argument key order does not make a retry a different operation", () => {
  const server = harness();
  const meta = { idempotencyKey: "order-1" };
  call(server, "task.create", { title: "Order", amountCents: 100 }, meta);
  const retry = call(server, "task.create", { amountCents: 100, title: "Order" }, meta);
  assert.equal(retry.result?._meta?.idempotencyReplayed, true);
  assert.equal(server.engine.taskCount(), 1);
});

test("same key with different arguments is refused by name, nothing executes", () => {
  const server = harness();
  const meta = { idempotencyKey: "create-2" };
  call(server, "task.create", { title: "First", amountCents: 500 }, meta);
  const reuse = call(server, "task.create", { title: "Second", amountCents: 500 }, meta);
  assert.equal(reuse.error?.code, IDEMPOTENCY_KEY_REUSE_CODE);
  assert.equal(reuse.error?.data.code, IDEMPOTENCY_KEY_REUSE);
  assert.equal(server.engine.taskCount(), 1);
  assert.equal(server.auditEntries().at(-1)?.idempotencyStatus, "reuse_rejected");
  assert.equal(server.idempotencyStats().reuseRejected, 1);
});

test("keys are scoped per tool: the same key on another tool executes", () => {
  const server = harness();
  const meta = { idempotencyKey: "shared-key" };
  const created = call(server, "task.create", { title: "Scoped", amountCents: 100 }, meta);
  const quote = call(server, "escrow.quote", { amountCents: 100 }, meta);
  assert.equal(created.result?._meta?.idempotencyReplayed, false);
  assert.equal(quote.result?._meta?.idempotencyReplayed, false);
  assert.equal(quote.result?.structuredContent?.feeCents, 3);
});

test("keys are scoped per caller: another OAuth principal executes", () => {
  const nowMs = 1_800_000_000_000;
  const server = new McpServer({
    apiKey: KEY,
    rateLimit: false,
    now: () => nowMs,
    oauth: {
      resource: "https://mcp.example.com/mcp",
      authorizationServers: ["https://auth.example.com"],
      scopesSupported: ["task:read", "task:write", "escrow:quote", "workspace:read"],
      validateToken: (token) =>
        token === "alice-token" || token === "bob-token"
          ? {
              principal: token === "alice-token" ? "alice" : "bob",
              audience: "https://mcp.example.com/mcp",
              expiresAtMs: nowMs + 60_000,
              scopes: ["task:write"],
              issuer: "https://auth.example.com",
            }
          : null,
    },
  });
  const params = {
    name: "task.create",
    arguments: { title: "Per caller", amountCents: 100 },
    _meta: { idempotencyKey: "caller-key" },
  };
  const alice = send(server, "tools/call", params, "Bearer alice-token");
  const bob = send(server, "tools/call", params, "Bearer bob-token");
  const aliceRetry = send(server, "tools/call", params, "Bearer alice-token");
  assert.equal(alice.result?.structuredContent?.id, "task-1");
  assert.equal(bob.result?.structuredContent?.id, "task-2");
  assert.equal(aliceRetry.result?.structuredContent?.id, "task-1");
  assert.equal(aliceRetry.result?._meta?.idempotencyReplayed, true);
  assert.equal(server.engine.taskCount(), 2);
});

test("a malformed key is named and the tool never runs", () => {
  const server = harness();
  const bad = call(
    server,
    "task.create",
    { title: "Nope", amountCents: 100 },
    { idempotencyKey: "not a key" },
  );
  assert.equal(bad.error?.data.code, INVALID_IDEMPOTENCY_KEY);
  assert.equal(bad.error?.data.category, "INVALID_ARGUMENTS");
  assert.equal(server.engine.taskCount(), 0);
});

test("auth runs before the store: no replay leak, no key poisoning", () => {
  const server = harness();
  const meta = { idempotencyKey: "auth-key" };
  const unauthenticated = send(server, "tools/call", {
    name: "task.create",
    apiKey: "wrong-key",
    arguments: { title: "Guarded", amountCents: 100 },
    _meta: meta,
  });
  assert.equal(unauthenticated.error?.data.code, "UNAUTHORIZED");
  // The unauthenticated attempt recorded nothing: the real call executes.
  const first = call(server, "task.create", { title: "Guarded", amountCents: 100 }, meta);
  assert.equal(first.result?._meta?.idempotencyReplayed, false);
  // And a wrong-key retry gets no replay.
  const leak = send(server, "tools/call", {
    name: "task.create",
    apiKey: "wrong-key",
    arguments: { title: "Guarded", amountCents: 100 },
    _meta: meta,
  });
  assert.equal(leak.error?.data.code, "UNAUTHORIZED");
  assert.equal(server.engine.taskCount(), 1);
});

test("a failed attempt releases its key for a later retry", () => {
  const server = harness();
  let attempts = 0;
  server.registerTool(
    {
      name: "flaky.charge",
      description: "Fails once, then succeeds",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error("downstream unavailable") as Error & { code: string };
        err.code = "DOWNSTREAM_UNAVAILABLE";
        throw err;
      }
      return { charged: true, attempts };
    },
  );
  const meta = { idempotencyKey: "charge-1" };
  const failed = call(server, "flaky.charge", {}, meta);
  assert.equal(failed.result?.isError, true);
  const retried = call(server, "flaky.charge", {}, meta);
  assert.equal(retried.result?.structuredContent?.charged, true);
  assert.equal(retried.result?._meta?.idempotencyReplayed, false);
  const replay = call(server, "flaky.charge", {}, meta);
  assert.equal(replay.result?._meta?.idempotencyReplayed, true);
  assert.equal(attempts, 2);
  assert.deepEqual(
    server.auditEntries().map((entry) => entry.idempotencyStatus),
    ["released", "executed", "replayed"],
  );
});

test("recorded payload is a snapshot: later mutation does not rewrite it", () => {
  const server = harness();
  const payload: Record<string, unknown> = { total: 42 };
  server.registerTool(
    {
      name: "snapshot.read",
      description: "Returns a mutable object",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => payload,
  );
  const meta = { idempotencyKey: "snap-1" };
  call(server, "snapshot.read", {}, meta);
  payload.total = 999;
  const replay = call(server, "snapshot.read", {}, meta);
  assert.equal(replay.result?.structuredContent?.total, 42);
});

test("handler sees the idempotency key in its call context", () => {
  const server = harness();
  let seen: string | undefined;
  server.registerTool(
    {
      name: "context.key",
      description: "Reports the key it was called with",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    (_args, context) => {
      seen = context.idempotencyKey;
      return { ok: true };
    },
  );
  call(server, "context.key", {}, { idempotencyKey: "ctx-1" });
  assert.equal(seen, "ctx-1");
});

test("TTL expiry re-executes and names the expired prior in audit", () => {
  let nowMs = 1_000_000;
  const server = harness({ now: () => nowMs, idempotencyTtlMs: 1000 });
  const meta = { idempotencyKey: "ttl-1" };
  const args = { title: "TTL", amountCents: 100 };
  call(server, "task.create", args, meta);
  nowMs += 999;
  assert.equal(call(server, "task.create", args, meta).result?._meta?.idempotencyReplayed, true);
  nowMs += 1;
  const expired = call(server, "task.create", args, meta);
  assert.equal(expired.result?._meta?.idempotencyReplayed, false);
  assert.equal(expired.result?.structuredContent?.id, "task-2");
  assert.equal(server.auditEntries().at(-1)?.idempotencyExpiredPrior, true);
  assert.equal(server.idempotencyStats().expired, 1);
});

test("capacity eviction is named in audit and the evicted key re-executes", () => {
  const server = harness({ maxIdempotencyKeys: 2 });
  for (const key of ["cap-a", "cap-b", "cap-c"]) {
    call(
      server,
      "task.create",
      { title: key, amountCents: 100 },
      { idempotencyKey: key },
    );
  }
  assert.equal(server.auditEntries().at(-1)?.idempotencyEvicted, 1);
  assert.equal(server.idempotencyStats().evicted, 1);
  const evictedRetry = call(
    server,
    "task.create",
    { title: "cap-a", amountCents: 100 },
    { idempotencyKey: "cap-a" },
  );
  assert.equal(evictedRetry.result?._meta?.idempotencyReplayed, false);
  assert.equal(server.engine.taskCount(), 4);
});

test("replay spends no rate-limit quota; a rate-limited attempt releases", () => {
  let nowMs = 1_000_000;
  const server = new McpServer({
    apiKey: KEY,
    now: () => nowMs,
    rateLimit: { capacity: 1, refillPerSecond: 1 },
    idempotencyTtlMs: 3_600_000,
  });
  const meta = { idempotencyKey: "quota-1" };
  const args = { title: "Quota", amountCents: 100 };
  assert.equal(call(server, "task.create", args, meta).result?._meta?.idempotencyReplayed, false);
  // Bucket is empty, but the replay executes nothing and still answers.
  assert.equal(call(server, "task.create", args, meta).result?._meta?.idempotencyReplayed, true);
  // A new key must execute, so it hits the empty bucket and releases.
  const limited = call(
    server,
    "task.create",
    { title: "Other", amountCents: 100 },
    { idempotencyKey: "quota-2" },
  );
  assert.equal(limited.error?.data.code, "RATE_LIMITED");
  assert.equal(server.auditEntries().at(-1)?.idempotencyStatus, "released");
  nowMs += 1000; // one token refills
  const retried = call(
    server,
    "task.create",
    { title: "Other", amountCents: 100 },
    { idempotencyKey: "quota-2" },
  );
  assert.equal(retried.result?._meta?.idempotencyReplayed, false);
  assert.equal(server.engine.taskCount(), 2);
});

test("a retry while the first attempt executes is refused by name", () => {
  const server = harness();
  let nested: RpcResponse | undefined;
  let executions = 0;
  server.registerTool(
    {
      name: "reentrant.charge",
      description: "Retries itself mid-execution",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => {
      executions += 1;
      nested = call(server, "reentrant.charge", {}, { idempotencyKey: "reentrant-1" });
      return { executions };
    },
  );
  const outer = call(server, "reentrant.charge", {}, { idempotencyKey: "reentrant-1" });
  assert.equal(outer.result?.structuredContent?.executions, 1);
  assert.equal(nested?.error?.code, IDEMPOTENCY_IN_FLIGHT_CODE);
  assert.equal(nested?.error?.data.code, IDEMPOTENCY_IN_FLIGHT);
  assert.equal(executions, 1);
  const replay = call(server, "reentrant.charge", {}, { idempotencyKey: "reentrant-1" });
  assert.equal(replay.result?._meta?.idempotencyReplayed, true);
  assert.equal(executions, 1);
});

test("a store full of in-flight keys refuses new keyed work by name", () => {
  const server = harness({ maxIdempotencyKeys: 1 });
  let nested: RpcResponse | undefined;
  server.registerTool(
    {
      name: "reentrant.other",
      description: "Starts a different keyed call mid-execution",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => {
      nested = call(server, "escrow.quote", { amountCents: 100 }, { idempotencyKey: "other-1" });
      return { ok: true };
    },
  );
  const outer = call(server, "reentrant.other", {}, { idempotencyKey: "outer-1" });
  assert.equal(outer.result?.structuredContent?.ok, true);
  assert.equal(nested?.error?.code, IDEMPOTENCY_STORE_FULL_CODE);
  assert.equal(nested?.error?.data.code, IDEMPOTENCY_STORE_FULL);
});

test("task-augmented call binds the key to its handle; retry replays it", async () => {
  const server = harness();
  let executions = 0;
  server.registerTool(
    {
      name: "slow.charge",
      description: "Async charge",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execution: { taskSupport: "optional" },
    },
    async () => {
      executions += 1;
      return { charged: true };
    },
  );
  const meta = { idempotencyKey: "slow-1" };
  const first = call(server, "slow.charge", {}, meta, { task: { ttl: 60_000 } });
  const taskId = first.result?.task?.taskId;
  assert.ok(taskId);
  assert.equal(first.result?._meta?.idempotencyReplayed, false);
  // Immediate retry, still working: same handle, no second task.
  const retry = call(server, "slow.charge", {}, meta, { task: { ttl: 60_000 } });
  assert.equal(retry.result?.task?.taskId, taskId);
  assert.equal(retry.result?._meta?.idempotencyReplayed, true);
  await new Promise((resolve) => setImmediate(resolve));
  // After settle the retry still replays the same handle, now completed.
  const settledRetry = call(server, "slow.charge", {}, meta, { task: {} });
  assert.equal(settledRetry.result?.task?.taskId, taskId);
  assert.equal(settledRetry.result?.task?.status, "completed");
  assert.equal(executions, 1);
  assert.equal(server.taskStats().retained, 1);
  // The settled result carries the idempotency marking too.
  const outcome = send(server, "tasks/result", { taskId, apiKey: KEY });
  assert.equal(outcome.result?._meta?.idempotencyReplayed, false);
  // Same key, synchronous shape: a different operation, refused.
  const syncReuse = call(server, "slow.charge", {}, meta);
  assert.equal(syncReuse.error?.data.code, IDEMPOTENCY_KEY_REUSE);
});

test("declaration verdicts do not poison a key", () => {
  const server = harness();
  const meta = { idempotencyKey: "verdict-1" };
  const unknown = call(server, "no.such.tool", {}, meta);
  assert.equal(unknown.error?.data.code, "UNKNOWN_TOOL");
  const created = call(server, "task.create", { title: "After", amountCents: 100 }, meta);
  assert.equal(created.result?._meta?.idempotencyReplayed, false);
  assert.equal(server.idempotencyStats().completed, 1);
});

test("unkeyed calls carry no idempotency marking and always execute", () => {
  const server = harness();
  const first = call(server, "task.create", { title: "Plain", amountCents: 100 });
  const second = call(server, "task.create", { title: "Plain", amountCents: 100 });
  assert.equal(first.result?._meta, undefined);
  assert.notEqual(
    first.result?.structuredContent?.id,
    second.result?.structuredContent?.id,
  );
  assert.equal(server.auditEntries()[0]?.idempotencyStatus, undefined);
});

test("malformed idempotency configuration fails at construction", () => {
  assert.throws(() => harness({ idempotencyTtlMs: 0 }), /ttlMs/);
  assert.throws(() => harness({ idempotencyTtlMs: 604_800_001 }), /ttlMs/);
  assert.throws(() => harness({ maxIdempotencyKeys: 0 }), /maxKeys/);
  assert.throws(() => harness({ maxIdempotencyKeys: 1.5 }), /maxKeys/);
});
