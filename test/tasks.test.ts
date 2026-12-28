import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TASK_CANCELLED_CODE,
  TASK_EXPIRED_CODE,
  TASK_NOT_FOUND_CODE,
  TASK_NOT_READY_CODE,
  TASK_REGISTRY_FULL_CODE,
  McpServer,
  type McpServerOptions,
} from "../src/server.js";
import type { ServerNotification } from "../src/notifications.js";
import {
  MAX_TASK_TTL_MS,
  TaskRegistry,
  parseTaskAugmentation,
  parseTaskIdParams,
  type McpTask,
} from "../src/tasks.js";

const KEY = "tasks-test-key";

interface RpcResponse {
  result?: {
    task?: McpTask;
    tasks?: McpTask[];
    nextCursor?: string;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    capabilities?: Record<string, unknown>;
    tools?: { name: string; execution?: { taskSupport: string } }[];
    [key: string]: unknown;
  } & Partial<McpTask>;
  error?: { code: number; message: string; data: { code: string; category?: string } };
}

function harness(options: McpServerOptions = {}): {
  server: McpServer;
  notifications: ServerNotification[];
  advanceClock: (ms: number) => void;
} {
  const notifications: ServerNotification[] = [];
  let nowMs = 1_700_000_000_000;
  const server = new McpServer({
    apiKey: KEY,
    rateLimit: false,
    now: () => nowMs,
    clientNotification: (n: ServerNotification) => notifications.push(n),
    ...options,
  });
  return {
    server,
    notifications,
    advanceClock: (ms: number) => {
      nowMs += ms;
    },
  };
}

function send(server: McpServer, message: unknown): RpcResponse {
  const raw = server.handleLine(JSON.stringify(message));
  assert.notEqual(raw, null);
  return JSON.parse(raw as string) as RpcResponse;
}

let nextId = 1;
function call(server: McpServer, method: string, params: unknown): RpcResponse {
  return send(server, { jsonrpc: "2.0", id: nextId++, method, params });
}

function initialize(server: McpServer, capabilities: unknown = {}): RpcResponse {
  return call(server, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities,
    clientInfo: { name: "t", version: "0" },
  });
}

function taskCall(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  task: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): RpcResponse {
  return call(server, "tools/call", { name, apiKey: KEY, arguments: args, task, ...extra });
}

function taskMethod(server: McpServer, method: string, taskId: string): RpcResponse {
  return call(server, method, { taskId, apiKey: KEY });
}

/** Let scheduled task execution and handler promises settle. */
async function tick(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("initialize advertises tasks and tools declare taskSupport", () => {
  const { server } = harness();
  const init = initialize(server);
  assert.deepEqual(init.result?.capabilities?.tasks, {
    list: {},
    cancel: {},
    requests: { tools: { call: {} } },
  });
  server.registerTool(
    { name: "plain.tool", description: "sync", inputSchema: { type: "object" } },
    () => ({}),
  );
  server.registerTool(
    {
      name: "long.tool",
      description: "async",
      inputSchema: { type: "object" },
      execution: { taskSupport: "required" },
    },
    async () => ({}),
  );
  const listed = call(server, "tools/list", {});
  const byName = new Map((listed.result?.tools ?? []).map((t) => [t.name, t]));
  assert.equal(byName.get("escrow.quote")?.execution?.taskSupport, "optional");
  assert.equal(byName.get("task.create")?.execution?.taskSupport, "optional");
  assert.equal(byName.get("plain.tool")?.execution, undefined);
  assert.equal(byName.get("long.tool")?.execution?.taskSupport, "required");
  assert.throws(
    () =>
      server.registerTool(
        {
          name: "bad.tool",
          description: "bad",
          inputSchema: { type: "object" },
          execution: { taskSupport: "sometimes" as never },
        },
        () => ({}),
      ),
    /taskSupport must be forbidden, optional, or required/,
  );
});

test("task-augmented built-in call returns a working handle, then completes", async () => {
  const { server, notifications } = harness();
  initialize(server);
  const created = taskCall(server, "escrow.quote", { amountCents: 10000 });
  assert.equal(created.error, undefined);
  const task = created.result?.task as McpTask;
  assert.match(task.taskId, /^mcp-task-1-[0-9a-f]{12}$/);
  assert.equal(task.status, "working");
  assert.equal(task.ttl, 300_000);
  assert.equal(task.pollInterval, 1_000);
  assert.equal(task.createdAt, task.lastUpdatedAt);

  // tasks/result never blocks: still working means TASK_NOT_READY.
  const early = taskMethod(server, "tasks/result", task.taskId);
  assert.equal(early.error?.code, TASK_NOT_READY_CODE);
  assert.equal(early.error?.data.code, "TASK_NOT_READY");

  await tick();
  const polled = taskMethod(server, "tasks/get", task.taskId);
  assert.equal(polled.result?.status, "completed");
  assert.equal(polled.result?.taskId, task.taskId);

  const fetched = taskMethod(server, "tasks/result", task.taskId);
  assert.equal(fetched.result?.isError, false);
  assert.equal(fetched.result?.structuredContent?.feeCents, 250);
  assert.equal(fetched.result?.structuredContent?.totalCents, 10250);

  const statusPushes = notifications.filter((n) => n.method === "notifications/tasks/status");
  assert.equal(statusPushes.length, 1);
  assert.equal(statusPushes[0]?.params.status, "completed");
  assert.equal(server.notificationStats().taskStatus, 1);

  // The original call is audited once, at settle; tasks/* under MCP_TASK.
  const audit = server.auditEntries();
  const toolCall = audit.filter((e) => e.action === "TOOL_CALL");
  assert.equal(toolCall.length, 1);
  assert.equal(toolCall[0]?.tool, "escrow.quote");
  assert.equal(toolCall[0]?.outcome, "SUCCESS");
  assert.deepEqual(
    audit.filter((e) => e.action === "MCP_TASK").map((e) => e.tool),
    ["tasks/result", "tasks/get", "tasks/result"],
  );
  assert.deepEqual(server.taskStats(), {
    retained: 1,
    working: 0,
    completed: 1,
    failed: 0,
    cancelled: 0,
    expired: 0,
    discardedLateResults: 0,
  });
});

test("async handler runs as a task with progress and log flowing during execution", async () => {
  const { server, notifications } = harness();
  initialize(server);
  const gate = deferred<string>();
  server.registerTool(
    {
      name: "report.build",
      description: "slow report",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async (_args, context) => {
      context.reportProgress({ progress: 1, total: 3, message: "collecting" });
      context.log("info", { event: "report_started" });
      const value = await gate.promise;
      context.reportProgress({ progress: 3, total: 3, message: "done" });
      return { report: value };
    },
  );
  const created = taskCall(server, "report.build", {}, {}, { _meta: { progressToken: "rep-1" } });
  const task = created.result?.task as McpTask;
  await tick();
  assert.equal(taskMethod(server, "tasks/get", task.taskId).result?.status, "working");
  assert.equal(taskMethod(server, "tasks/result", task.taskId).error?.data.code, "TASK_NOT_READY");
  assert.deepEqual(
    notifications.filter((n) => n.method === "notifications/progress").map((n) => n.params.progress),
    [1],
  );
  assert.equal(
    notifications.filter((n) => n.method === "notifications/message").length,
    1,
  );

  gate.resolve("q4-summary");
  await tick();
  assert.equal(taskMethod(server, "tasks/get", task.taskId).result?.status, "completed");
  assert.equal(
    taskMethod(server, "tasks/result", task.taskId).result?.structuredContent?.report,
    "q4-summary",
  );
  assert.deepEqual(
    notifications.filter((n) => n.method === "notifications/progress").map((n) => n.params.progress),
    [1, 3],
  );
});

test("async handlers refuse synchronous calls before the handler body runs", async () => {
  const { server } = harness();
  initialize(server);
  let ran = false;
  server.registerTool(
    {
      name: "slow.tool",
      description: "async",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async () => {
      ran = true;
      return {};
    },
  );
  const refused = call(server, "tools/call", { name: "slow.tool", apiKey: KEY, arguments: {} });
  assert.equal(refused.result?.isError, true);
  const error = refused.result?.structuredContent?.error as { code: string };
  assert.equal(error.code, "ASYNC_TOOL_REQUIRES_TASK");
  assert.equal(ran, false);

  // A promise-returning (non-async) handler is refused the same way.
  server.registerTool(
    {
      name: "sneaky.tool",
      description: "promise",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    () => Promise.resolve({}),
  );
  const sneaky = call(server, "tools/call", { name: "sneaky.tool", apiKey: KEY, arguments: {} });
  assert.equal(
    (sneaky.result?.structuredContent?.error as { code: string }).code,
    "ASYNC_TOOL_REQUIRES_TASK",
  );
});

test("taskSupport forbidden/required gate both directions and leave no handle", async () => {
  const { server } = harness();
  initialize(server);
  server.registerTool(
    { name: "plain.tool", description: "sync", inputSchema: { type: "object" } },
    () => ({ ok: true }),
  );
  const forbidden = taskCall(server, "plain.tool", {});
  assert.equal(forbidden.error?.code, -32602);
  assert.equal(forbidden.error?.data.code, "TASK_NOT_SUPPORTED");
  assert.equal(server.taskStats().retained, 0);

  server.registerTool(
    {
      name: "must.task",
      description: "task only",
      inputSchema: { type: "object" },
      execution: { taskSupport: "required" },
    },
    async () => ({ ok: true }),
  );
  const required = call(server, "tools/call", { name: "must.task", apiKey: KEY, arguments: {} });
  assert.equal(required.error?.data.code, "TASK_REQUIRED");
  const created = taskCall(server, "must.task", {});
  assert.equal(created.result?.task?.status, "working");
  await tick();
  assert.equal(taskMethod(server, "tasks/get", created.result?.task?.taskId as string).result?.status, "completed");
});

test("unknown tool and malformed augmentation fail closed with no handle", () => {
  const { server } = harness();
  initialize(server);
  const unknown = taskCall(server, "nope.tool", {});
  assert.equal(unknown.error?.code, -32002);
  assert.equal(unknown.error?.data.code, "UNKNOWN_TOOL");

  for (const task of ["yes", { ttl: 0 }, { ttl: 1.5 }, { ttl: "1000" }, { priority: 1 }]) {
    const resp = call(server, "tools/call", {
      name: "escrow.quote",
      apiKey: KEY,
      arguments: { amountCents: 1 },
      task,
    });
    assert.equal(resp.error?.data.code, "INVALID_PARAMS", JSON.stringify(task));
  }
  assert.equal(server.taskStats().retained, 0);
});

test("failed tasks replay the exact synchronous failure", async () => {
  const { server, notifications } = harness();
  initialize(server);
  // Domain failure: stored tool result with isError.
  const domain = taskCall(server, "task.get", { id: "task-999" });
  const domainId = domain.result?.task?.taskId as string;
  await tick();
  const domainView = taskMethod(server, "tasks/get", domainId);
  assert.equal(domainView.result?.status, "failed");
  assert.match(domainView.result?.statusMessage ?? "", /task-999/);
  const domainResult = taskMethod(server, "tasks/result", domainId);
  assert.equal(domainResult.result?.isError, true);
  assert.equal(
    (domainResult.result?.structuredContent?.error as { code: string }).code,
    "NOT_FOUND",
  );

  // Argument-shape failure: stored JSON-RPC error.
  const shape = taskCall(server, "escrow.quote", {});
  const shapeId = shape.result?.task?.taskId as string;
  await tick();
  assert.equal(taskMethod(server, "tasks/get", shapeId).result?.status, "failed");
  const shapeResult = taskMethod(server, "tasks/result", shapeId);
  assert.equal(shapeResult.error?.code, -32602);
  assert.equal(shapeResult.error?.data.code, "INVALID_PARAMS");
  assert.equal(shapeResult.error?.data.category, "INVALID_ARGUMENTS");

  // Failure logs land at settle time, tool name and code only.
  const logs = notifications
    .filter((n) => n.method === "notifications/message")
    .map((n) => n.params.data as { tool: string; code: string });
  assert.deepEqual(logs, [
    { event: "tool_execution_failed", tool: "task.get", code: "NOT_FOUND" },
    { event: "tool_execution_failed", tool: "escrow.quote", code: "INVALID_PARAMS" },
  ]);
});

test("tasks/cancel aborts the handler signal and discards its late result", async () => {
  const { server, notifications } = harness();
  initialize(server);
  const gate = deferred<string>();
  let observedSignal: AbortSignal | undefined;
  let observedCancelled: (() => boolean) | undefined;
  server.registerTool(
    {
      name: "long.tool",
      description: "long",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async (_args, context) => {
      observedSignal = context.signal;
      observedCancelled = context.isCancelled;
      return { value: await gate.promise };
    },
  );
  const created = taskCall(server, "long.tool", {});
  const taskId = created.result?.task?.taskId as string;
  await tick();
  assert.equal(observedSignal?.aborted, false);

  const cancelled = taskMethod(server, "tasks/cancel", taskId);
  assert.equal(cancelled.result?.status, "cancelled");
  assert.equal(cancelled.result?.statusMessage, "cancelled by client");
  assert.equal(observedSignal?.aborted, true);
  assert.equal(observedCancelled?.(), true);
  assert.equal(
    notifications.filter((n) => n.method === "notifications/tasks/status").length,
    1,
  );

  const fetched = taskMethod(server, "tasks/result", taskId);
  assert.equal(fetched.error?.code, TASK_CANCELLED_CODE);
  assert.equal(fetched.error?.data.code, "TASK_CANCELLED");

  // Idempotent: cancelling again returns the same terminal view.
  assert.equal(taskMethod(server, "tasks/cancel", taskId).result?.status, "cancelled");

  gate.resolve("too late");
  await tick();
  assert.equal(taskMethod(server, "tasks/get", taskId).result?.status, "cancelled");
  assert.equal(server.taskStats().discardedLateResults, 1);
  const toolCall = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(toolCall.length, 1);
  assert.equal(toolCall[0]?.errorCode, "TASK_CANCELLED");
});

test("cancelling a completed task returns it unchanged", async () => {
  const { server } = harness();
  initialize(server);
  const created = taskCall(server, "escrow.quote", { amountCents: 100 });
  const taskId = created.result?.task?.taskId as string;
  await tick();
  const cancelled = taskMethod(server, "tasks/cancel", taskId);
  assert.equal(cancelled.result?.status, "completed");
  assert.equal(taskMethod(server, "tasks/result", taskId).result?.isError, false);
});

test("ttl expiry is fail-closed at the deadline and distinct from unknown", async () => {
  const { server, advanceClock } = harness();
  initialize(server);
  const created = taskCall(server, "escrow.quote", { amountCents: 100 }, { ttl: 1000 });
  const taskId = created.result?.task?.taskId as string;
  assert.equal(created.result?.task?.ttl, 1000);
  await tick();
  advanceClock(999);
  assert.equal(taskMethod(server, "tasks/get", taskId).result?.status, "completed");
  advanceClock(1); // exactly at the deadline: expired
  const expired = taskMethod(server, "tasks/get", taskId);
  assert.equal(expired.error?.code, TASK_EXPIRED_CODE);
  assert.equal(expired.error?.data.code, "TASK_EXPIRED");
  assert.equal(taskMethod(server, "tasks/result", taskId).error?.data.code, "TASK_EXPIRED");
  assert.equal(taskMethod(server, "tasks/cancel", taskId).error?.data.code, "TASK_EXPIRED");
  assert.deepEqual(call(server, "tasks/list", { apiKey: KEY }).result?.tasks, []);
  assert.equal(server.taskStats().expired, 1);

  const unknown = taskMethod(server, "tasks/get", "mcp-task-999-deadbeefdead");
  assert.equal(unknown.error?.code, TASK_NOT_FOUND_CODE);
  assert.equal(unknown.error?.data.code, "TASK_NOT_FOUND");
});

test("a working task past its ttl is aborted and its result discarded", async () => {
  const { server, advanceClock } = harness();
  initialize(server);
  const gate = deferred<string>();
  let signal: AbortSignal | undefined;
  server.registerTool(
    {
      name: "slow.tool",
      description: "slow",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async (_args, context) => {
      signal = context.signal;
      return { value: await gate.promise };
    },
  );
  const created = taskCall(server, "slow.tool", {}, { ttl: 500 });
  const taskId = created.result?.task?.taskId as string;
  await tick();
  advanceClock(500);
  assert.equal(taskMethod(server, "tasks/get", taskId).error?.data.code, "TASK_EXPIRED");
  assert.equal(signal?.aborted, true);
  gate.resolve("late");
  await tick();
  assert.equal(server.taskStats().discardedLateResults, 1);
  const toolCall = server.auditEntries().filter((e) => e.action === "TOOL_CALL");
  assert.equal(toolCall[0]?.errorCode, "TASK_EXPIRED");
});

test("requested ttl is clamped to the server ceiling and reported honestly", () => {
  const { server } = harness({ taskTtlMs: 60_000, taskPollIntervalMs: 250 });
  initialize(server);
  const clamped = taskCall(server, "escrow.quote", { amountCents: 1 }, { ttl: 999_999_999 });
  assert.equal(clamped.result?.task?.ttl, MAX_TASK_TTL_MS);
  const defaulted = taskCall(server, "escrow.quote", { amountCents: 1 });
  assert.equal(defaulted.result?.task?.ttl, 60_000);
  assert.equal(defaulted.result?.task?.pollInterval, 250);
});

test("tasks/* require the API key and reject malformed params", async () => {
  const { server } = harness();
  initialize(server);
  const created = taskCall(server, "escrow.quote", { amountCents: 100 });
  const taskId = created.result?.task?.taskId as string;
  await tick();
  for (const method of ["tasks/get", "tasks/result", "tasks/cancel"]) {
    assert.equal(call(server, method, { taskId }).error?.data.code, "UNAUTHORIZED", method);
    assert.equal(
      call(server, method, { taskId, apiKey: "wrong" }).error?.data.code,
      "UNAUTHORIZED",
      method,
    );
    assert.equal(call(server, method, { apiKey: KEY }).error?.data.code, "INVALID_PARAMS", method);
    assert.equal(
      call(server, method, { taskId, apiKey: KEY, extra: 1 }).error?.data.code,
      "INVALID_PARAMS",
      method,
    );
  }
  assert.equal(call(server, "tasks/list", {}).error?.data.code, "UNAUTHORIZED");
  // An unauthenticated task-augmented call creates no handle.
  const before = server.taskStats().retained;
  const refused = call(server, "tools/call", {
    name: "escrow.quote",
    arguments: { amountCents: 1 },
    task: {},
  });
  assert.equal(refused.error?.data.code, "UNAUTHORIZED");
  assert.equal(server.taskStats().retained, before);
});

test("tasks/list paginates with the shared cursor scheme", async () => {
  const { server } = harness();
  initialize(server);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const created = taskCall(server, "escrow.quote", { amountCents: i });
    ids.push(created.result?.task?.taskId as string);
  }
  await tick();
  const page1 = call(server, "tasks/list", { apiKey: KEY, pageSize: 2 });
  assert.deepEqual(page1.result?.tasks?.map((t) => t.taskId), ids.slice(0, 2));
  assert.equal(typeof page1.result?.nextCursor, "string");
  const page2 = call(server, "tasks/list", {
    apiKey: KEY,
    pageSize: 2,
    cursor: page1.result?.nextCursor,
  });
  assert.deepEqual(page2.result?.tasks?.map((t) => t.taskId), ids.slice(2));
  assert.equal(page2.result?.nextCursor, undefined);

  const tampered = call(server, "tasks/list", { apiKey: KEY, cursor: "AAAA" });
  assert.equal(tampered.error?.data.code, "INVALID_CURSOR");
  // A cursor issued for another list is rejected here.
  const toolsPage = call(server, "tools/list", { pageSize: 2 });
  const cross = call(server, "tasks/list", {
    apiKey: KEY,
    cursor: toolsPage.result?.nextCursor,
  });
  assert.equal(cross.error?.data.code, "INVALID_CURSOR");
});

test("a full registry fails closed until ttl expiry frees a slot", async () => {
  const { server, advanceClock } = harness({ maxTasks: 1 });
  initialize(server);
  const gate = deferred<string>();
  server.registerTool(
    {
      name: "hold.tool",
      description: "holds",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async () => ({ value: await gate.promise }),
  );
  const first = taskCall(server, "hold.tool", {}, { ttl: 1000 });
  assert.equal(first.result?.task?.status, "working");
  const refused = taskCall(server, "escrow.quote", { amountCents: 1 });
  assert.equal(refused.error?.code, TASK_REGISTRY_FULL_CODE);
  assert.equal(refused.error?.data.code, "TASK_REGISTRY_FULL");
  advanceClock(1000);
  const after = taskCall(server, "escrow.quote", { amountCents: 1 });
  assert.equal(after.result?.task?.status, "working");
  gate.resolve("done");
  await tick();
});

test("built-in task progress reports executing then completed at settle", async () => {
  const { server, notifications } = harness();
  initialize(server);
  const created = taskCall(
    server,
    "escrow.quote",
    { amountCents: 100 },
    {},
    { _meta: { progressToken: "quote-task" } },
  );
  assert.equal(created.result?.task?.status, "working");
  await tick();
  assert.deepEqual(
    notifications
      .filter((n) => n.method === "notifications/progress")
      .map((n) => [n.params.progressToken, n.params.progress]),
    [
      ["quote-task", 1],
      ["quote-task", 2],
    ],
  );
  // The token is forgotten at settle, so a later call may reuse it.
  const again = call(server, "tools/call", {
    name: "escrow.quote",
    apiKey: KEY,
    arguments: { amountCents: 100 },
    _meta: { progressToken: "quote-task" },
  });
  assert.equal(again.result?.isError, false);
});

test("elicitation happens before task creation; decline creates no task", async () => {
  const accepted = harness({
    clientRequest: async () => ({
      action: "accept",
      content: { title: "Elicited task", amountCents: 500 },
    }),
  });
  initialize(accepted.server, { elicitation: {} });
  const line = JSON.stringify({
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: { name: "task.create", apiKey: KEY, arguments: {}, task: {} },
  });
  const resp = JSON.parse((await accepted.server.handleLineAsync(line)) as string) as RpcResponse;
  assert.equal(resp.result?.task?.status, "working");
  await tick();
  const taskId = resp.result?.task?.taskId as string;
  assert.equal(taskMethod(accepted.server, "tasks/get", taskId).result?.status, "completed");
  assert.equal(
    taskMethod(accepted.server, "tasks/result", taskId).result?.structuredContent?.title,
    "Elicited task",
  );

  const declined = harness({
    clientRequest: async () => ({ action: "decline" }),
  });
  initialize(declined.server, { elicitation: {} });
  const declinedResp = JSON.parse(
    (await declined.server.handleLineAsync(line)) as string,
  ) as RpcResponse;
  assert.equal(declinedResp.result?.isError, true);
  assert.equal(declined.server.taskStats().retained, 0);
});

test("notifications/cancelled for the creating request does not cancel the task", async () => {
  const { server } = harness();
  initialize(server);
  const gate = deferred<string>();
  server.registerTool(
    {
      name: "hold.tool",
      description: "holds",
      inputSchema: { type: "object" },
      execution: { taskSupport: "optional" },
    },
    async () => ({ value: await gate.promise }),
  );
  const created = send(server, {
    jsonrpc: "2.0",
    id: 777,
    method: "tools/call",
    params: { name: "hold.tool", apiKey: KEY, arguments: {}, task: {} },
  });
  const taskId = created.result?.task?.taskId as string;
  await tick();
  // The creating request already answered with the handle; cancelling
  // its id is an ignored no-op — tasks/cancel is the abandonment path.
  server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 777 },
    }),
  );
  assert.equal(server.cancellationStats().ignored, 1);
  assert.equal(taskMethod(server, "tasks/get", taskId).result?.status, "working");
  gate.resolve("done");
  await tick();
  assert.equal(taskMethod(server, "tasks/get", taskId).result?.status, "completed");
});

test("tasks survive a fresh initialize (polling by handle after reconnect)", async () => {
  const { server } = harness();
  initialize(server);
  const created = taskCall(server, "escrow.quote", { amountCents: 100 });
  const taskId = created.result?.task?.taskId as string;
  await tick();
  initialize(server);
  assert.equal(taskMethod(server, "tasks/get", taskId).result?.status, "completed");
  assert.equal(taskMethod(server, "tasks/result", taskId).result?.isError, false);
});

test("parse helpers and registry discard semantics are pinned", () => {
  assert.deepEqual(parseTaskAugmentation({}), {});
  assert.deepEqual(parseTaskAugmentation({ task: {} }), { task: {} });
  assert.deepEqual(parseTaskAugmentation({ task: { ttl: 5 } }), { task: { ttl: 5 } });
  assert.match(
    (parseTaskAugmentation({ task: { ttl: -1 } }) as { error: string }).error,
    /positive integer/,
  );
  assert.deepEqual(parseTaskIdParams("tasks/get", { taskId: "x", apiKey: "k" }), { taskId: "x" });
  assert.match(
    (parseTaskIdParams("tasks/get", { taskId: "" }) as { error: string }).error,
    /non-empty/,
  );

  let nowMs = 0;
  const registry = new TaskRegistry({ now: () => nowMs, maxTasks: 2 });
  const task = registry.create("tool", 100);
  assert.equal(registry.outcome(task.taskId), "working");
  const settled = registry.settle(task.taskId, "completed", { kind: "result", value: 1 });
  assert.equal(settled?.status, "completed");
  // A second settle is a discarded late result, never a status flip.
  assert.equal(registry.settle(task.taskId, "failed", { kind: "result", value: 2 }), undefined);
  assert.equal((registry.get(task.taskId) as McpTask).status, "completed");
  assert.equal(registry.stats().discardedLateResults, 1);
  nowMs = 100;
  assert.equal(registry.get(task.taskId), "expired");
  assert.equal(registry.get("never-issued"), undefined);
});
