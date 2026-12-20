import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import {
  AuditLog,
  TokenBucketRateLimiter,
  TOOL_ERROR_TAXONOMY,
  fingerprintApiKey,
  hashArguments,
} from "../src/audit.js";

const KEY = "audit-test-key-456";

interface RpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: { code: string; category?: string; retryAfterMs?: number } };
}

function toolCall(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  apiKey: unknown = KEY,
): RpcResponse {
  const raw = server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, apiKey, arguments: args } }),
  );
  assert.notEqual(raw, null);
  return JSON.parse(raw as string) as RpcResponse;
}

test("successful call writes a structured audit record without leaking the key", () => {
  const server = new McpServer({ apiKey: KEY });
  const resp = toolCall(server, "task.create", { title: "Audited", amountCents: 2500 });
  assert.equal(resp.error, undefined);
  const entries = server.auditEntries();
  assert.equal(entries.length, 1);
  const record = entries[0] as NonNullable<(typeof entries)[0]>;
  assert.equal(record.seq, 1);
  assert.equal(record.tool, "task.create");
  assert.equal(record.outcome, "SUCCESS");
  assert.equal(record.errorCode, undefined);
  assert.match(record.keyFingerprint, /^sha256:[0-9a-f]{16}$/);
  assert.equal(record.keyFingerprint, fingerprintApiKey(KEY));
  assert.match(record.argsHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(record.argsHash, hashArguments({ title: "Audited", amountCents: 2500 }));
  assert.ok(!Number.isNaN(Date.parse(record.at)), "at is an ISO timestamp");
  assert.equal(typeof record.durationMs, "number");
  assert.ok(record.durationMs >= 0);
  // Neither the plaintext key nor argument values appear anywhere in the log.
  const serialized = JSON.stringify(entries);
  assert.ok(!serialized.includes(KEY), "audit log must not contain the plaintext key");
  assert.ok(!serialized.includes("Audited"), "audit log must not contain argument values");
});

test("args hash is key-order independent and value sensitive", () => {
  assert.equal(hashArguments({ a: 1, b: { c: 2, d: 3 } }), hashArguments({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(hashArguments({ a: 1 }), hashArguments({ a: 2 }));
  assert.equal(fingerprintApiKey(undefined), "none");
  assert.equal(fingerprintApiKey(""), "none");
  assert.equal(fingerprintApiKey(42), "none");
});

test("all five error categories are hit once and audited with their wire codes", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: { capacity: 3, refillPerSecond: 0.001 } });

  // AUTH_FAILED
  const auth = toolCall(server, "task.get", { id: "task-1" }, "wrong-key");
  assert.equal(auth.error?.code, -32001);
  assert.equal(auth.error?.data.code, "UNAUTHORIZED");
  assert.equal(auth.error?.data.category, "AUTH_FAILED");

  // UNKNOWN_TOOL (consumes one token)
  const unknown = toolCall(server, "task.delete", {});
  assert.equal(unknown.error?.code, -32002);
  assert.equal(unknown.error?.data.category, "UNKNOWN_TOOL");

  // INVALID_ARGUMENTS (consumes one token)
  const invalid = toolCall(server, "task.create", { amountCents: 100 });
  assert.equal(invalid.error?.code, -32602);
  assert.equal(invalid.error?.data.code, "INVALID_PARAMS");
  assert.equal(invalid.error?.data.category, "INVALID_ARGUMENTS");

  // TOOL_EXECUTION_FAILED: domain failure as an MCP tool result (last token)
  const created = toolCall(server, "task.create", { title: "T", amountCents: 100 });
  const id = (created.result as { structuredContent: { id: string } }).structuredContent.id;
  const execution = toolCall(server, "task.advance", { id, event: "pay" });
  assert.equal(execution.error?.data.category, "RATE_LIMITED", "bucket of 3 is now empty");

  const server2 = new McpServer({ apiKey: KEY });
  const created2 = toolCall(server2, "task.create", { title: "T", amountCents: 100 });
  const id2 = (created2.result as { structuredContent: { id: string } }).structuredContent.id;
  const failed = toolCall(server2, "task.advance", { id: id2, event: "pay" });
  const failedResult = failed.result as {
    isError: boolean;
    structuredContent: { error: { code: string; category: string } };
  };
  assert.equal(failedResult.isError, true);
  assert.equal(failedResult.structuredContent.error.code, "INVALID_TRANSITION");
  assert.equal(failedResult.structuredContent.error.category, "TOOL_EXECUTION_FAILED");

  // RATE_LIMITED audited on the first server
  const outcomes = server.auditEntries().map((e) => e.outcome);
  assert.deepEqual(outcomes, ["AUTH_FAILED", "UNKNOWN_TOOL", "INVALID_ARGUMENTS", "SUCCESS", "RATE_LIMITED"]);
  const rateLimited = server.auditEntries()[4] as NonNullable<ReturnType<McpServer["auditEntries"]>[0]>;
  assert.equal(rateLimited.errorCode, "RATE_LIMITED");
  assert.equal(server2.auditEntries()[1]?.outcome, "TOOL_EXECUTION_FAILED");
  assert.equal(server2.auditEntries()[1]?.errorCode, "INVALID_TRANSITION");
});

test("taxonomy table matches the wire mapping for every category", () => {
  assert.equal(TOOL_ERROR_TAXONOMY.AUTH_FAILED.jsonRpcCode, -32001);
  assert.equal(TOOL_ERROR_TAXONOMY.AUTH_FAILED.wireCode, "UNAUTHORIZED");
  assert.equal(TOOL_ERROR_TAXONOMY.UNKNOWN_TOOL.jsonRpcCode, -32002);
  assert.equal(TOOL_ERROR_TAXONOMY.INVALID_ARGUMENTS.jsonRpcCode, -32602);
  assert.equal(TOOL_ERROR_TAXONOMY.INVALID_ARGUMENTS.wireCode, "INVALID_PARAMS");
  assert.equal(TOOL_ERROR_TAXONOMY.TOOL_EXECUTION_FAILED.jsonRpcCode, null);
  assert.equal(TOOL_ERROR_TAXONOMY.TOOL_EXECUTION_FAILED.delivery, "tool-result");
  assert.equal(TOOL_ERROR_TAXONOMY.RATE_LIMITED.jsonRpcCode, -32003);
  assert.equal(TOOL_ERROR_TAXONOMY.RATE_LIMITED.wireCode, "RATE_LIMITED");
});

test("rate limit rejects before execution and recovers after refill", () => {
  let nowMs = 1_700_000_000_000;
  const server = new McpServer({
    apiKey: KEY,
    rateLimit: { capacity: 2, refillPerSecond: 1 },
    now: () => nowMs,
  });
  toolCall(server, "task.create", { title: "One", amountCents: 100 });
  toolCall(server, "task.create", { title: "Two", amountCents: 100 });
  assert.equal(server.engine.taskCount(), 2);

  const limited = toolCall(server, "task.create", { title: "Three", amountCents: 100 });
  assert.equal(limited.error?.code, -32003);
  assert.equal(limited.error?.data.code, "RATE_LIMITED");
  assert.equal(limited.error?.data.category, "RATE_LIMITED");
  assert.ok((limited.error?.data.retryAfterMs ?? 0) > 0, "retryAfterMs is reported");
  // The over-limit call never executed: no third task was created.
  assert.equal(server.engine.taskCount(), 2);

  nowMs += 1000; // one token refills at 1/second
  const recovered = toolCall(server, "task.create", { title: "Three", amountCents: 100 });
  assert.equal(recovered.error, undefined);
  assert.equal(server.engine.taskCount(), 3);
});

test("failed auth attempts do not consume the authenticated key's quota", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: { capacity: 1, refillPerSecond: 0.001 } });
  toolCall(server, "task.create", { title: "Nope", amountCents: 1 }, "wrong-key");
  toolCall(server, "task.create", { title: "Nope", amountCents: 1 }, "also-wrong");
  const ok = toolCall(server, "task.create", { title: "Yes", amountCents: 1 });
  assert.equal(ok.error, undefined, "quota untouched by auth failures");
  const limited = toolCall(server, "task.create", { title: "More", amountCents: 1 });
  assert.equal(limited.error?.data.category, "RATE_LIMITED");
});

test("token buckets are isolated per key fingerprint", () => {
  let nowMs = 0;
  const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1, now: () => nowMs });
  const a = fingerprintApiKey("key-a");
  const b = fingerprintApiKey("key-b");
  assert.equal(limiter.tryAcquire(a).allowed, true);
  assert.equal(limiter.tryAcquire(a).allowed, false);
  assert.equal(limiter.tryAcquire(b).allowed, true, "key-b has its own bucket");
  assert.equal(limiter.bucketCount(), 2);
  nowMs += 500;
  const half = limiter.tryAcquire(a);
  assert.equal(half.allowed, false);
  assert.equal(half.retryAfterMs, 500);
  nowMs += 500;
  assert.equal(limiter.tryAcquire(a).allowed, true);
});

test("rate limiting can be disabled while auditing stays on", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  assert.equal(server.rateLimiter, null);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(toolCall(server, "escrow.quote", { amountCents: 100 }).error, undefined);
  }
  assert.equal(server.auditEntries().length, 5);
});

test("audit ring evicts oldest records and keeps sequence numbers honest", () => {
  const server = new McpServer({ apiKey: KEY, auditCapacity: 3 });
  for (let i = 0; i < 5; i += 1) {
    toolCall(server, "escrow.quote", { amountCents: 100 + i });
  }
  const entries = server.auditEntries();
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.seq), [3, 4, 5]);
  assert.equal(server.auditLog.size, 3);
  assert.equal(server.auditLog.droppedCount, 2);
});

test("NDJSON export parses line by line and mirrors the ring", () => {
  const server = new McpServer({ apiKey: KEY, auditCapacity: 10 });
  assert.equal(server.exportAuditNdjson(), "");
  toolCall(server, "task.create", { title: "Export me", amountCents: 700 });
  toolCall(server, "task.get", { id: "task-404" });
  const ndjson = server.exportAuditNdjson();
  assert.ok(ndjson.endsWith("\n"));
  const lines = ndjson.trim().split("\n");
  assert.equal(lines.length, 2);
  const parsed = lines.map((line) => JSON.parse(line) as { outcome: string; errorCode?: string });
  assert.equal(parsed[0]?.outcome, "SUCCESS");
  assert.equal(parsed[1]?.outcome, "TOOL_EXECUTION_FAILED");
  assert.equal(parsed[1]?.errorCode, "NOT_FOUND");
  assert.ok(!ndjson.includes(KEY));
});

test("audit duration comes from the injected clock", () => {
  let calls = 0;
  const base = 1_700_000_000_000;
  const server = new McpServer({
    apiKey: KEY,
    now: () => {
      calls += 1;
      // start read, limiter read, end read: end is 7ms after start.
      return calls >= 3 ? base + 7 : base;
    },
  });
  toolCall(server, "escrow.quote", { amountCents: 100 });
  const record = server.auditEntries()[0] as NonNullable<ReturnType<McpServer["auditEntries"]>[0]>;
  assert.equal(record.durationMs, 7);
  assert.equal(record.at, new Date(base).toISOString());
});

test("audit entries are defensive copies", () => {
  const server = new McpServer({ apiKey: KEY });
  toolCall(server, "escrow.quote", { amountCents: 100 });
  const entries = server.auditEntries();
  (entries[0] as { outcome: string }).outcome = "TAMPERED";
  assert.equal(server.auditEntries()[0]?.outcome, "SUCCESS");
});

test("malformed tools/call (missing name) is audited as INVALID_ARGUMENTS", () => {
  const server = new McpServer({ apiKey: KEY });
  const raw = server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { apiKey: KEY } }),
  );
  const resp = JSON.parse(raw as string) as RpcResponse;
  assert.equal(resp.error?.data.category, "INVALID_ARGUMENTS");
  const record = server.auditEntries()[0] as NonNullable<ReturnType<McpServer["auditEntries"]>[0]>;
  assert.equal(record.tool, "(missing)");
  assert.equal(record.outcome, "INVALID_ARGUMENTS");
  assert.equal(record.keyFingerprint, fingerprintApiKey(KEY));
});

test("audit and limiter configuration fails closed on invalid values", () => {
  assert.throws(() => new AuditLog({ capacity: 0 }), /positive integer/);
  assert.throws(() => new AuditLog({ capacity: 2.5 }), /positive integer/);
  assert.throws(() => new TokenBucketRateLimiter({ capacity: 0 }), /positive integer/);
  assert.throws(() => new TokenBucketRateLimiter({ refillPerSecond: 0 }), /positive finite/);
  assert.throws(() => new TokenBucketRateLimiter({ refillPerSecond: Number.NaN }), /positive finite/);
  assert.throws(() => new McpServer({ apiKey: KEY, auditCapacity: -1 }), /positive integer/);
});
