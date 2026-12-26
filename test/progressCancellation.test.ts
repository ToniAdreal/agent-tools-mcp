import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import type { ServerNotification } from "../src/notifications.js";
import {
  ProgressValidationError,
  RequestTracker,
  parseCancelledParams,
  parseProgressToken,
  validateProgressUpdate,
} from "../src/progress.js";

const KEY = "progress-cancellation-test-key";

interface RpcResponse {
  result?: {
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data: { code: string; category?: string } };
}

function harness(options: { sink?: boolean } = {}): {
  server: McpServer;
  notifications: ServerNotification[];
} {
  const notifications: ServerNotification[] = [];
  const server = new McpServer({
    apiKey: KEY,
    ...(options.sink === false
      ? {}
      : { clientNotification: (n: ServerNotification) => notifications.push(n) }),
  });
  return { server, notifications };
}

function send(server: McpServer, message: unknown): RpcResponse | null {
  const raw = server.handleLine(JSON.stringify(message));
  return raw === null ? null : (JSON.parse(raw) as RpcResponse);
}

function initialize(server: McpServer, capabilities: unknown = {}): void {
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities, clientInfo: { name: "t", version: "0" } },
  });
  assert.notEqual(resp, null);
}

function progressOf(notifications: ServerNotification[]): Record<string, unknown>[] {
  return notifications
    .filter((n) => n.method === "notifications/progress")
    .map((n) => n.params);
}

test("built-in tool with a progressToken reports executing then completed, monotonic", () => {
  const { server, notifications } = harness();
  initialize(server);
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "escrow.quote",
      apiKey: KEY,
      arguments: { amountCents: 10000 },
      _meta: { progressToken: "quote-1" },
    },
  });
  assert.equal(resp?.result?.isError, false);
  assert.deepEqual(progressOf(notifications), [
    { progressToken: "quote-1", progress: 1, total: 2, message: "executing escrow.quote" },
    { progressToken: "quote-1", progress: 2, total: 2, message: "completed escrow.quote" },
  ]);
  assert.equal(server.notificationStats().progress, 2);
});

test("no progressToken means no progress notifications at all", () => {
  const { server, notifications } = harness();
  initialize(server);
  send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "escrow.quote", apiKey: KEY, arguments: { amountCents: 100 } },
  });
  assert.deepEqual(progressOf(notifications), []);
});

test("numeric progress tokens work and a token is reusable after its request ends", () => {
  const { server, notifications } = harness();
  initialize(server);
  for (const id of [2, 3]) {
    send(server, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "escrow.quote",
        apiKey: KEY,
        arguments: { amountCents: 100 },
        _meta: { progressToken: 7 },
      },
    });
  }
  assert.deepEqual(
    progressOf(notifications).map((p) => p.progress),
    [1, 2, 1, 2],
  );
});

test("a failing built-in tool reports executing but never completed", () => {
  const { server, notifications } = harness();
  initialize(server);
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "task.get",
      apiKey: KEY,
      arguments: { id: "task-404" },
      _meta: { progressToken: "get-1" },
    },
  });
  assert.equal(resp?.result?.isError, true);
  assert.deepEqual(
    progressOf(notifications).map((p) => p.progress),
    [1],
  );
});

test("malformed progressToken fails closed with INVALID_PARAMS and nothing executes", () => {
  const { server, notifications } = harness();
  initialize(server);
  for (const token of ["", true, null, {}, []]) {
    const resp = send(server, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "task.create",
        apiKey: KEY,
        arguments: { title: "Nope", amountCents: 1 },
        _meta: { progressToken: token },
      },
    });
    assert.equal(resp?.error?.code, -32602);
    assert.equal(resp?.error?.data.code, "INVALID_PARAMS");
  }
  const badMeta = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "escrow.quote", apiKey: KEY, arguments: { amountCents: 1 }, _meta: "x" },
  });
  assert.equal(badMeta?.error?.data.code, "INVALID_PARAMS");
  assert.equal(server.engine.listTasks().length, 0);
  assert.deepEqual(progressOf(notifications), []);
});

test("progress without a notification sink is suppressed and counted, tool still runs", () => {
  const { server } = harness({ sink: false });
  initialize(server);
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "escrow.quote",
      apiKey: KEY,
      arguments: { amountCents: 100 },
      _meta: { progressToken: "quote-1" },
    },
  });
  assert.equal(resp?.result?.isError, false);
  const stats = server.notificationStats();
  assert.equal(stats.progress, 0);
  assert.equal(stats.suppressed, 2);
});

test("custom tool handler reports its own progress scale through the context", () => {
  const { server, notifications } = harness();
  initialize(server);
  const seen: boolean[] = [];
  server.registerTool(
    { name: "batch.run", description: "Run a batch", inputSchema: { type: "object" } },
    (_args, context) => {
      seen.push(context.reportProgress({ progress: 1, total: 3, message: "step 1" }));
      // Non-increasing updates are suppressed, not sent.
      seen.push(context.reportProgress({ progress: 1, total: 3 }));
      seen.push(context.reportProgress({ progress: 3, total: 3, message: "done" }));
      return { ok: true, token: context.progressToken, cancelled: context.isCancelled() };
    },
  );
  notifications.length = 0; // drop the tools list_changed from registration
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "batch.run", apiKey: KEY, arguments: {}, _meta: { progressToken: "batch-1" } },
  });
  assert.deepEqual(seen, [true, false, true]);
  assert.deepEqual(resp?.result?.structuredContent, {
    ok: true,
    token: "batch-1",
    cancelled: false,
  });
  assert.deepEqual(progressOf(notifications), [
    { progressToken: "batch-1", progress: 1, total: 3, message: "step 1" },
    { progressToken: "batch-1", progress: 3, total: 3, message: "done" },
  ]);
  assert.equal(server.notificationStats().suppressed, 1);
});

test("custom handler progress without a token is a no-op returning false", () => {
  const { server, notifications } = harness();
  initialize(server);
  server.registerTool(
    { name: "quiet.run", description: "Quiet", inputSchema: { type: "object" } },
    (_args, context) => ({ reported: context.reportProgress({ progress: 1 }) }),
  );
  notifications.length = 0;
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "quiet.run", apiKey: KEY, arguments: {} },
  });
  assert.deepEqual(resp?.result?.structuredContent, { reported: false });
  assert.deepEqual(progressOf(notifications), []);
});

test("malformed progress update from a handler surfaces as INVALID_PROGRESS tool error", () => {
  const { server } = harness();
  initialize(server);
  server.registerTool(
    { name: "bad.progress", description: "Bad", inputSchema: { type: "object" } },
    (_args, context) => {
      context.reportProgress({ progress: 5, total: 3 });
      return { ok: true };
    },
  );
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "bad.progress", apiKey: KEY, arguments: {}, _meta: { progressToken: "b" } },
  });
  assert.equal(resp?.result?.isError, true);
  const structured = resp?.result?.structuredContent as { error: { code: string } };
  assert.equal(structured.error.code, "INVALID_PROGRESS");
});

test("progress update validation: bounds, total, and message cap", () => {
  assert.deepEqual(validateProgressUpdate({ progress: 0 }), { progress: 0 });
  assert.throws(() => validateProgressUpdate({ progress: -1 }), ProgressValidationError);
  assert.throws(() => validateProgressUpdate({ progress: Number.NaN }), ProgressValidationError);
  assert.throws(() => validateProgressUpdate({ progress: 1, total: 0 }), ProgressValidationError);
  assert.throws(() => validateProgressUpdate({ progress: 2, total: 1 }), ProgressValidationError);
  assert.throws(
    () => validateProgressUpdate({ progress: 1, message: "x".repeat(201) }),
    ProgressValidationError,
  );
  assert.deepEqual(parseProgressToken({ _meta: { other: 1 } }), {});
  assert.deepEqual(parseProgressToken({}), {});
});

test("cancelling an unknown or completed id is ignored and counted, never answered", () => {
  const { server } = harness();
  initialize(server);
  const resp = send(server, {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 999, reason: "changed my mind" },
  });
  assert.equal(resp, null);
  // A completed request id is equally unknown to the tracker.
  send(server, { jsonrpc: "2.0", id: 2, method: "ping" });
  send(server, {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 2 },
  });
  // Malformed cancellations cancel nothing and count as ignored.
  send(server, { jsonrpc: "2.0", method: "notifications/cancelled", params: {} });
  send(server, { jsonrpc: "2.0", method: "notifications/cancelled" });
  assert.deepEqual(server.cancellationStats(), { inFlight: 0, cancelled: 0, ignored: 4 });
});

test("RequestTracker distinguishes numeric and string ids and repeat cancels", () => {
  const tracker = new RequestTracker();
  assert.equal(tracker.begin(1), true);
  assert.equal(tracker.begin(1), false); // duplicate live id
  assert.equal(tracker.begin("1"), true);
  assert.equal(tracker.cancel("1", "stop"), true);
  assert.equal(tracker.isCancelled(1), false);
  assert.equal(tracker.isCancelled("1"), true);
  assert.equal(tracker.cancellationReason("1"), "stop");
  assert.equal(tracker.cancel("1"), false); // repeat
  tracker.end(1);
  tracker.end("1");
  assert.deepEqual(tracker.stats(), { inFlight: 0, cancelled: 1, ignored: 1 });
  assert.deepEqual(parseCancelledParams({ requestId: 3, reason: "x".repeat(300) }), {
    requestId: 3,
    reason: "x".repeat(200),
  });
  assert.equal("error" in parseCancelledParams({ requestId: "" }), true);
});

test("cancellation during the elicitation wait: tool never executes, no response, audited", async () => {
  const notifications: ServerNotification[] = [];
  let answerElicitation: ((value: unknown) => void) | undefined;
  const server = new McpServer({
    apiKey: KEY,
    clientNotification: (n) => notifications.push(n),
    clientRequest: () =>
      new Promise((resolve) => {
        answerElicitation = resolve;
      }),
  });
  initialize(server, { elicitation: { form: {} } });
  const pending = server.handleLineAsync(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: {
        name: "task.create",
        apiKey: KEY,
        arguments: {},
        _meta: { progressToken: "create-42" },
      },
    }),
  );
  // The elicitation round-trip is outstanding; progress 0/2 went out.
  assert.deepEqual(progressOf(notifications), [
    { progressToken: "create-42", progress: 0, total: 2, message: "waiting for user input" },
  ]);
  assert.equal(server.cancellationStats().inFlight, 1);
  const cancelResp = send(server, {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 42, reason: "user pressed stop" },
  });
  assert.equal(cancelResp, null);
  assert.equal(server.cancellationStats().cancelled, 1);
  // The user then accepts the elicitation, but the request is dead.
  answerElicitation?.({
    action: "accept",
    content: { title: "Should not exist", amountCents: 100 },
  });
  const response = await pending;
  assert.equal(response, null, "no response is sent for a cancelled request");
  assert.equal(server.engine.listTasks().length, 0, "the tool never executed");
  assert.deepEqual(server.cancellationStats(), { inFlight: 0, cancelled: 1, ignored: 0 });
  const audit = server.auditEntries();
  const cancelled = audit.find((entry) => entry.errorCode === "REQUEST_CANCELLED");
  assert.notEqual(cancelled, undefined);
  assert.equal(cancelled?.tool, "task.create");
  assert.equal(
    JSON.stringify(audit).includes("user pressed stop"),
    false,
    "the cancellation reason is not stored",
  );
  // The progress token was forgotten: reusing it starts a fresh sequence.
  notifications.length = 0;
  send(server, {
    jsonrpc: "2.0",
    id: 43,
    method: "tools/call",
    params: {
      name: "escrow.quote",
      apiKey: KEY,
      arguments: { amountCents: 100 },
      _meta: { progressToken: "create-42" },
    },
  });
  assert.deepEqual(
    progressOf(notifications).map((p) => p.progress),
    [1, 2],
  );
});

test("elicitation wait without cancellation still executes and reports 0 -> 1 -> 2", async () => {
  const notifications: ServerNotification[] = [];
  const server = new McpServer({
    apiKey: KEY,
    clientNotification: (n) => notifications.push(n),
    clientRequest: async () => ({
      action: "accept",
      content: { title: "Elicited", amountCents: 500 },
    }),
  });
  initialize(server, { elicitation: { form: {} } });
  const raw = await server.handleLineAsync(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: {
        name: "task.create",
        apiKey: KEY,
        arguments: {},
        _meta: { progressToken: "create-42" },
      },
    }),
  );
  assert.notEqual(raw, null);
  assert.equal(server.engine.listTasks().length, 1);
  assert.deepEqual(
    progressOf(notifications).map((p) => p.progress),
    [0, 1, 2],
  );
  assert.deepEqual(server.cancellationStats(), { inFlight: 0, cancelled: 0, ignored: 0 });
});

test("_meta is accepted on the other guarded and open surfaces", () => {
  const { server } = harness();
  initialize(server);
  const created = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "task.create", apiKey: KEY, arguments: { title: "T", amountCents: 1 } },
  });
  const taskId = (created?.result?.structuredContent as { id: string }).id;
  for (const [method, params] of [
    ["tools/list", { _meta: { progressToken: "x" } }],
    ["resources/list", { apiKey: KEY, _meta: { progressToken: "x" } }],
    ["resources/read", { apiKey: KEY, uri: `task://${taskId}`, _meta: { progressToken: "x" } }],
    ["resources/subscribe", { apiKey: KEY, uri: `task://${taskId}`, _meta: {} }],
    ["resources/unsubscribe", { apiKey: KEY, uri: `task://${taskId}`, _meta: {} }],
    [
      "prompts/get",
      { apiKey: KEY, name: "dispute-brief", arguments: { taskId }, _meta: { progressToken: 1 } },
    ],
    [
      "completion/complete",
      {
        apiKey: KEY,
        ref: { type: "ref/prompt", name: "dispute-brief" },
        argument: { name: "focus", value: "late" },
        _meta: { progressToken: "x" },
      },
    ],
  ] as const) {
    const resp = send(server, { jsonrpc: "2.0", id: 3, method, params });
    assert.equal(resp?.error, undefined, `${method} should accept _meta`);
  }
});
