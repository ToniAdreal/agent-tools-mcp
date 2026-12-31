import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer, type McpServerOptions } from "../src/server.js";
import type { ServerNotification } from "../src/notifications.js";
import {
  INVALID_TRACE_CONTEXT,
  childTraceContext,
  extractTraceContext,
  formatTraceparent,
  generateSpanId,
  parseTraceparent,
  parseTracestate,
  traceMeta,
} from "../src/trace-context.js";

const KEY = "trace-context-test-key";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_ID = "00f067aa0ba902b7";
const SAMPLED = `00-${TRACE_ID}-${PARENT_ID}-01`;
const UNSAMPLED = `00-${TRACE_ID}-${PARENT_ID}-00`;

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

function harness(options: McpServerOptions = {}): {
  server: McpServer;
  notifications: ServerNotification[];
} {
  const notifications: ServerNotification[] = [];
  const server = new McpServer({
    apiKey: KEY,
    clientNotification: (n: ServerNotification) => notifications.push(n),
    ...options,
  });
  return { server, notifications };
}

let nextId = 1;
function send(server: McpServer, method: string, params: unknown): RpcResponse {
  const raw = server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  );
  assert.notEqual(raw, null);
  return JSON.parse(raw as string) as RpcResponse;
}

function initialize(server: McpServer): void {
  send(server, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  });
}

function quote(server: McpServer, meta?: Record<string, unknown>): RpcResponse {
  return send(server, "tools/call", {
    name: "escrow.quote",
    apiKey: KEY,
    arguments: { amountCents: 10000 },
    ...(meta !== undefined ? { _meta: meta } : {}),
  });
}

test("parseTraceparent accepts sampled, unsampled, and future versions", () => {
  const sampled = parseTraceparent(SAMPLED);
  assert.ok("context" in sampled);
  assert.deepEqual(sampled.context, {
    version: "00",
    traceId: TRACE_ID,
    parentId: PARENT_ID,
    flags: "01",
    sampled: true,
  });
  const unsampled = parseTraceparent(UNSAMPLED);
  assert.ok("context" in unsampled);
  assert.equal(unsampled.context.sampled, false);
  // A future version may append fields; the first four still parse.
  const future = parseTraceparent(`01-${TRACE_ID}-${PARENT_ID}-01-extra`);
  assert.ok("context" in future);
  assert.equal(future.context.traceId, TRACE_ID);
});

test("parseTraceparent rejects malformed headers by name, never normalizes", () => {
  const bad: unknown[] = [
    `ff-${TRACE_ID}-${PARENT_ID}-01`, // version ff is invalid
    `00-${"0".repeat(32)}-${PARENT_ID}-01`, // zero trace-id
    `00-${TRACE_ID}-${"0".repeat(16)}-01`, // zero parent-id
    `00-${TRACE_ID.toUpperCase()}-${PARENT_ID}-01`, // uppercase hex
    `00-${TRACE_ID.slice(1)}-${PARENT_ID}-01`, // short trace-id
    `00-${TRACE_ID}-${PARENT_ID}-1`, // short flags
    `00-${TRACE_ID}-${PARENT_ID}-01-extra`, // version 00, five fields
    ` ${SAMPLED}`, // surrounding whitespace
    `${TRACE_ID}-${PARENT_ID}-01`, // missing version
    "",
    42,
    null,
  ];
  for (const value of bad) {
    const parsed = parseTraceparent(value);
    assert.ok("error" in parsed, String(value));
  }
});

test("parseTracestate preserves unknown vendor keys and rejects duplicates", () => {
  const parsed = parseTracestate("vendor-a=abc,tenant@vendor-b=xyz");
  assert.ok("value" in parsed);
  assert.equal(parsed.value, "vendor-a=abc,tenant@vendor-b=xyz");
  assert.equal(parsed.truncated, false);
  for (const value of ["a=1,a=2", "Vendor=1", "a", "a=", "a=b=c", "=1", ""]) {
    assert.ok("error" in parseTracestate(value), value);
  }
});

test("parseTracestate truncates whole members from the right at W3C ceilings", () => {
  const many = Array.from({ length: 40 }, (_, i) => `k${i}=v`).join(",");
  const byMembers = parseTracestate(many);
  assert.ok("value" in byMembers);
  assert.equal(byMembers.truncated, true);
  assert.equal(byMembers.value.split(",").length, 32);

  const long = `a=${"x".repeat(200)},b=${"y".repeat(200)},c=${"z".repeat(200)}`;
  const byLength = parseTracestate(long);
  assert.ok("value" in byLength);
  assert.equal(byLength.truncated, true);
  assert.ok(byLength.value.length <= 512);
  assert.ok(byLength.value.startsWith("a="));
  assert.ok(!byLength.value.includes("c="));
});

test("extractTraceContext: none, tracestate-only invalid, malformed named", () => {
  assert.deepEqual(extractTraceContext({}), { kind: "none" });
  assert.deepEqual(extractTraceContext({ _meta: { progressToken: "x" } }), { kind: "none" });
  const orphan = extractTraceContext({ _meta: { tracestate: "a=1" } });
  assert.equal(orphan.kind, "invalid");
  if (orphan.kind === "invalid") assert.equal(orphan.code, INVALID_TRACE_CONTEXT);
  const malformed = extractTraceContext({ _meta: { traceparent: "nope" } });
  assert.equal(malformed.kind, "invalid");
  const badState = extractTraceContext({
    _meta: { traceparent: SAMPLED, tracestate: "a=1,a=2" },
  });
  assert.equal(badState.kind, "invalid");
});

test("child span keeps the trace, inherits sampling, propagates tracestate", () => {
  const extraction = extractTraceContext({
    _meta: { traceparent: SAMPLED, tracestate: "vendor-a=abc" },
  });
  assert.equal(extraction.kind, "valid");
  if (extraction.kind !== "valid") return;
  const child = childTraceContext(extraction.context, "1234567890abcdef");
  assert.equal(child.traceId, TRACE_ID);
  assert.equal(child.parentSpanId, PARENT_ID);
  assert.equal(child.spanId, "1234567890abcdef");
  assert.equal(child.traceparent, `00-${TRACE_ID}-1234567890abcdef-01`);
  assert.deepEqual(traceMeta(child), {
    traceparent: child.traceparent,
    tracestate: "vendor-a=abc",
  });
  assert.equal(
    formatTraceparent({ traceId: TRACE_ID, spanId: PARENT_ID, sampled: false }),
    UNSAMPLED,
  );
  assert.throws(() => childTraceContext(extraction.context, "0".repeat(16)), /span id/);
  // A zero draw is retried, never propagated.
  let draws = 0;
  const minted = generateSpanId((bytes) => {
    draws += 1;
    return Buffer.alloc(bytes, draws === 1 ? 0 : 7);
  });
  assert.equal(minted, "0707070707070707");
});

test("traced call: child span in result _meta, progress, and audit", () => {
  const { server, notifications } = harness();
  initialize(server);
  const resp = quote(server, {
    progressToken: "quote-1",
    traceparent: SAMPLED,
    tracestate: "vendor-a=abc",
  });
  assert.equal(resp.result?.isError, false);
  const meta = resp.result?._meta;
  assert.ok(meta !== undefined);
  const childHeader = meta.traceparent as string;
  const parts = childHeader.split("-");
  assert.equal(parts[0], "00");
  assert.equal(parts[1], TRACE_ID);
  assert.match(parts[2] as string, /^[0-9a-f]{16}$/);
  assert.notEqual(parts[2], PARENT_ID);
  assert.equal(parts[3], "01");
  assert.equal(meta.tracestate, "vendor-a=abc");

  const progress = notifications.filter((n) => n.method === "notifications/progress");
  assert.equal(progress.length, 2);
  for (const note of progress) {
    assert.deepEqual(note.params._meta, meta);
  }

  const audit = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.traceId, TRACE_ID);
  assert.equal(audit[0]?.spanId, parts[2]);
  assert.equal(audit[0]?.parentSpanId, PARENT_ID);
  assert.equal(audit[0]?.sampled, true);
  assert.equal(audit[0]?.traceContextError, undefined);
});

test("untraced call carries no trace fields anywhere", () => {
  const { server } = harness();
  initialize(server);
  const resp = quote(server);
  assert.equal(resp.result?._meta, undefined);
  const audit = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(audit[0]?.traceId, undefined);
  assert.equal(audit[0]?.spanId, undefined);
  assert.equal(audit[0]?.sampled, undefined);
});

test("malformed trace context is named in audit and _meta, request still runs", () => {
  const { server } = harness();
  initialize(server);
  const resp = quote(server, { traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01` });
  assert.equal(resp.result?.isError, false);
  assert.equal(resp.result?.structuredContent?.totalCents, 10250);
  assert.equal(resp.result?._meta?.traceContextError, INVALID_TRACE_CONTEXT);
  assert.match(String(resp.result?._meta?.traceContextErrorReason), /ff/);
  const audit = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(audit[0]?.outcome, "SUCCESS");
  assert.equal(audit[0]?.traceContextError, INVALID_TRACE_CONTEXT);
  assert.equal(audit[0]?.traceId, undefined);
});

test("sampled=0 still executes and audits, marked unsampled everywhere", () => {
  const { server } = harness();
  initialize(server);
  const resp = quote(server, { traceparent: UNSAMPLED });
  assert.equal(resp.result?.isError, false);
  assert.match(String(resp.result?._meta?.traceparent), /-00$/);
  const audit = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(audit[0]?.sampled, false);
  assert.equal(audit[0]?.traceId, TRACE_ID);
});

test("tool failure result and its error log carry the child traceparent", () => {
  const { server, notifications } = harness();
  initialize(server);
  const resp = send(server, "tools/call", {
    name: "task.get",
    apiKey: KEY,
    arguments: { id: "task-999" },
    _meta: { traceparent: SAMPLED },
  });
  assert.equal(resp.result?.isError, true);
  const meta = resp.result?._meta;
  assert.match(String(meta?.traceparent), new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));
  const logs = notifications.filter((n) => n.method === "notifications/message");
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0]?.params._meta, meta);
});

test("trace grants nothing: auth failure and rate limit reject, audited with trace", () => {
  const { server } = harness({ rateLimit: { capacity: 1, refillPerSecond: 0.001 } });
  initialize(server);
  const unauthenticated = send(server, "tools/call", {
    name: "escrow.quote",
    apiKey: "wrong-key",
    arguments: { amountCents: 10000 },
    _meta: { traceparent: SAMPLED },
  });
  assert.equal(unauthenticated.error?.data.code, "UNAUTHORIZED");

  assert.equal(quote(server, { traceparent: SAMPLED }).result?.isError, false);
  const limited = quote(server, { traceparent: SAMPLED });
  assert.equal(limited.error?.data.code, "RATE_LIMITED");

  const audit = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.deepEqual(
    audit.map((e) => e.outcome),
    ["AUTH_FAILED", "SUCCESS", "RATE_LIMITED"],
  );
  for (const entry of audit) assert.equal(entry.traceId, TRACE_ID);
});

test("embedder handler sees the child span; its log notification carries it", () => {
  const { server, notifications } = harness();
  initialize(server);
  server.registerTool(
    {
      name: "demo.traced",
      description: "Reports its trace context.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    (_args, context) => {
      context.log("info", { step: "inside" });
      return {
        traceId: context.traceContext?.traceId ?? null,
        parentSpanId: context.traceContext?.parentSpanId ?? null,
        traceparent: context.traceContext?.traceparent ?? null,
      };
    },
  );
  const resp = send(server, "tools/call", {
    name: "demo.traced",
    apiKey: KEY,
    arguments: {},
    _meta: { traceparent: SAMPLED },
  });
  const structured = resp.result?.structuredContent;
  assert.equal(structured?.traceId, TRACE_ID);
  assert.equal(structured?.parentSpanId, PARENT_ID);
  assert.equal(structured?.traceparent, resp.result?._meta?.traceparent);
  const logs = notifications.filter((n) => n.method === "notifications/message");
  assert.equal(
    (logs[0]?.params._meta as Record<string, unknown>)?.traceparent,
    structured?.traceparent,
  );
});

test("task-augmented call: handle and settled result share the child span", async () => {
  const { server } = harness();
  initialize(server);
  const created = send(server, "tools/call", {
    name: "escrow.quote",
    apiKey: KEY,
    arguments: { amountCents: 10000 },
    task: {},
    _meta: { traceparent: SAMPLED },
  });
  const taskId = created.result?.task?.taskId;
  assert.ok(taskId !== undefined);
  const handleMeta = created.result?._meta;
  assert.match(String(handleMeta?.traceparent), new RegExp(`^00-${TRACE_ID}-`));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  const fetched = send(server, "tasks/result", { taskId, apiKey: KEY });
  assert.equal(fetched.result?.isError, false);
  assert.deepEqual(fetched.result?._meta, handleMeta);
  const audit = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.traceId, TRACE_ID);
  assert.equal(
    audit[0]?.spanId,
    String(handleMeta?.traceparent).split("-")[2],
  );
});
