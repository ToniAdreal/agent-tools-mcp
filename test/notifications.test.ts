import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import { NotificationHub, type ServerNotification } from "../src/notifications.js";

const KEY = "notifications-test-key";

interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: { code: string; category?: string } };
}

function harness(sink?: (n: ServerNotification) => void): {
  server: McpServer;
  notifications: ServerNotification[];
} {
  const notifications: ServerNotification[] = [];
  const server = new McpServer({
    apiKey: KEY,
    clientNotification: sink ?? ((n) => notifications.push(n)),
  });
  return { server, notifications };
}

function call(server: McpServer, method: string, params?: unknown): RpcResponse {
  const raw = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  assert.notEqual(raw, null, "expected a response");
  return JSON.parse(raw as string) as RpcResponse;
}

function initialize(server: McpServer): RpcResponse {
  return call(server, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
}

function tool(server: McpServer, name: string, args: Record<string, unknown>): RpcResponse {
  return call(server, "tools/call", { name, apiKey: KEY, arguments: args });
}

function createTask(server: McpServer): string {
  const resp = tool(server, "task.create", { title: "Watch me", amountCents: 100 });
  const result = resp.result as { structuredContent: { id: string }; isError: boolean };
  assert.equal(result.isError, false);
  return result.structuredContent.id;
}

function subscribe(server: McpServer, uri: string, apiKey: unknown = KEY): RpcResponse {
  return call(server, "resources/subscribe", { uri, apiKey });
}

function unsubscribe(server: McpServer, uri: string): RpcResponse {
  return call(server, "resources/unsubscribe", { uri, apiKey: KEY });
}

function methods(notifications: ServerNotification[]): string[] {
  return notifications.map((n) => n.method);
}

test("capability advertisement matches the wired transport", () => {
  const { server } = harness();
  const init = initialize(server);
  assert.deepEqual(init.result?.capabilities, {
    tools: { listChanged: true },
    resources: { subscribe: true, listChanged: true },
    prompts: { listChanged: true },
    completions: {},
    tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
    logging: {},
  });

  const bare = new McpServer({ apiKey: KEY });
  const bareInit = initialize(bare);
  assert.deepEqual(bareInit.result?.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
    completions: {},
    tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
  });
  const rejected = subscribe(bare, "audit://recent");
  assert.equal(rejected.error?.code, -32005);
  assert.equal(rejected.error?.data.code, "SUBSCRIPTIONS_UNAVAILABLE");
  assert.deepEqual(bare.subscribedResources(), []);
});

test("subscribed resource changes push updated with the URI only", () => {
  const { server, notifications } = harness();
  initialize(server);
  const id = createTask(server);
  assert.equal(subscribe(server, `task://${id}`).error, undefined);
  assert.deepEqual(server.subscribedResources(), [`task://${id}`]);

  tool(server, "task.advance", { id, event: "publish" });
  assert.deepEqual(methods(notifications), [
    "notifications/resources/list_changed",
    "notifications/resources/updated",
  ]);
  assert.deepEqual(notifications[1]?.params, { uri: `task://${id}` });
  // The settlement view changed too but was never subscribed, so its
  // update was suppressed rather than pushed.
  assert.equal(server.notificationStats().suppressed, 1);
});

test("unsubscribed resources never push updates", () => {
  const { server, notifications } = harness();
  initialize(server);
  const id = createTask(server);
  notifications.length = 0;
  tool(server, "task.advance", { id, event: "publish" });
  assert.deepEqual(notifications, []);
  assert.equal(server.notificationStats().sent, 1); // only the create list_changed
});

test("unsubscribe stops updates; subscribe and unsubscribe are idempotent", () => {
  const { server, notifications } = harness();
  initialize(server);
  const id = createTask(server);
  assert.equal(subscribe(server, `settlement://${id}`).error, undefined);
  assert.equal(subscribe(server, `settlement://${id}`).error, undefined);
  assert.deepEqual(server.subscribedResources(), [`settlement://${id}`]);

  tool(server, "task.advance", { id, event: "publish" });
  assert.deepEqual(
    notifications.filter((n) => n.method === "notifications/resources/updated").length,
    1,
  );

  assert.equal(unsubscribe(server, `settlement://${id}`).error, undefined);
  assert.equal(unsubscribe(server, `settlement://${id}`).error, undefined);
  assert.deepEqual(server.subscribedResources(), []);
  notifications.length = 0;
  tool(server, "task.advance", { id, event: "start" });
  assert.deepEqual(notifications, []);
});

test("unknown and malformed subscription URIs are named errors", () => {
  const { server } = harness();
  initialize(server);
  createTask(server);

  const missing = subscribe(server, "task://task-99");
  assert.equal(missing.error?.code, -32004);
  assert.equal(missing.error?.data.code, "RESOURCE_NOT_FOUND");

  for (const uri of ["task://../audit/recent", "task://{taskId}", "escrow://task-1", "task://"]) {
    const resp = subscribe(server, uri);
    assert.equal(resp.error?.code, -32602, uri);
    assert.equal(resp.error?.data.code, "INVALID_RESOURCE_URI", uri);
  }
  const noUri = call(server, "resources/subscribe", { apiKey: KEY });
  assert.equal(noUri.error?.data.code, "INVALID_PARAMS");
  const extra = call(server, "resources/subscribe", {
    uri: "audit://recent",
    apiKey: KEY,
    surprise: true,
  });
  assert.equal(extra.error?.data.code, "INVALID_PARAMS");
  assert.deepEqual(server.subscribedResources(), []);
});

test("subscribe requires the API key and is audited", () => {
  const { server } = harness();
  initialize(server);
  const id = createTask(server);

  const rejected = subscribe(server, `task://${id}`, "wrong-key");
  assert.equal(rejected.error?.code, -32001);
  assert.equal(rejected.error?.data.code, "UNAUTHORIZED");
  assert.deepEqual(server.subscribedResources(), []);

  assert.equal(subscribe(server, `task://${id}`).error, undefined);
  const records = server
    .auditEntries()
    .filter((r) => r.tool === "resources/subscribe")
    .map((r) => [r.action, r.outcome]);
  assert.deepEqual(records, [
    ["RESOURCE_READ", "AUTH_FAILED"],
    ["RESOURCE_READ", "SUCCESS"],
  ]);
});

test("resources list_changed fires on task creation, only after initialize", () => {
  const { server, notifications } = harness();
  createTask(server); // before initialize: suppressed, counted
  assert.deepEqual(notifications, []);
  assert.equal(server.notificationStats().suppressed, 1);

  initialize(server);
  createTask(server);
  assert.deepEqual(methods(notifications), ["notifications/resources/list_changed"]);
});

test("tool registration announces list_changed and the tool runs guarded", () => {
  const { server, notifications } = harness();
  initialize(server);
  server.registerTool(
    {
      name: "math.double",
      description: "Double an integer.",
      inputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    },
    (args) => {
      if (!Number.isInteger(args.n)) {
        throw Object.assign(new Error("n must be an integer"), { code: "VALIDATION" });
      }
      return { doubled: (args.n as number) * 2 };
    },
  );
  assert.deepEqual(methods(notifications), ["notifications/tools/list_changed"]);

  const list = call(server, "tools/list");
  const names = (list.result?.tools as { name: string }[]).map((t) => t.name);
  assert.ok(names.includes("math.double"));

  const ok = tool(server, "math.double", { n: 21 });
  assert.deepEqual(
    (ok.result as { structuredContent: unknown }).structuredContent,
    { doubled: 42 },
  );
  const bad = tool(server, "math.double", { n: 1.5 });
  const badResult = bad.result as {
    isError: boolean;
    structuredContent: { error: { code: string } };
  };
  assert.equal(badResult.isError, true);
  assert.equal(badResult.structuredContent.error.code, "VALIDATION");

  assert.throws(
    () =>
      server.registerTool(
        { name: "math.double", description: "again", inputSchema: { type: "object" } },
        () => null,
      ),
    /already registered/,
  );
  assert.throws(
    () =>
      server.registerTool(
        { name: "task.create", description: "shadow", inputSchema: { type: "object" } },
        () => null,
      ),
    /already registered/,
  );
  assert.equal(server.unregisterTool("task.create"), false);

  notifications.length = 0;
  assert.equal(server.unregisterTool("math.double"), true);
  assert.deepEqual(methods(notifications), ["notifications/tools/list_changed"]);
  assert.equal(tool(server, "math.double", { n: 1 }).error?.data.code, "UNKNOWN_TOOL");
});

test("prompt registration announces list_changed and renders guarded", () => {
  const { server, notifications } = harness();
  initialize(server);
  const id = createTask(server);
  notifications.length = 0;
  server.registerPrompt(
    {
      name: "standup-note",
      description: "One-line standup note for a task.",
      arguments: [{ name: "taskId", description: "Task id.", required: true }],
    },
    (args) => `Standup: working on ${args.taskId}`,
  );
  assert.deepEqual(methods(notifications), ["notifications/prompts/list_changed"]);

  const list = call(server, "prompts/list");
  const names = (list.result?.prompts as { name: string }[]).map((p) => p.name);
  assert.ok(names.includes("standup-note"));

  const got = call(server, "prompts/get", {
    name: "standup-note",
    apiKey: KEY,
    arguments: { taskId: id },
  });
  const messages = got.result?.messages as { content: { text: string } }[];
  assert.equal(messages[0]?.content.text, `Standup: working on ${id}`);

  const missingArg = call(server, "prompts/get", {
    name: "standup-note",
    apiKey: KEY,
    arguments: {},
  });
  assert.equal(missingArg.error?.data.code, "INVALID_PARAMS");

  const completion = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "standup-note" },
    argument: { name: "taskId", value: "" },
  });
  assert.deepEqual(
    (completion.result?.completion as { values: string[] }).values,
    [id],
  );

  assert.throws(
    () =>
      server.registerPrompt(
        { name: "dispute-brief", description: "shadow", arguments: [] },
        () => "x",
      ),
    /already registered/,
  );
  assert.equal(server.unregisterPrompt("dispute-brief"), false);

  notifications.length = 0;
  assert.equal(server.unregisterPrompt("standup-note"), true);
  assert.deepEqual(methods(notifications), ["notifications/prompts/list_changed"]);
  const gone = call(server, "prompts/get", {
    name: "standup-note",
    apiKey: KEY,
    arguments: { taskId: id },
  });
  assert.equal(gone.error?.data.code, "UNKNOWN_PROMPT");
});

test("a failing prompt renderer is a named error, not a crash", () => {
  const { server } = harness();
  initialize(server);
  server.registerPrompt(
    { name: "boom", description: "Always fails.", arguments: [] },
    () => {
      throw new Error("renderer exploded");
    },
  );
  const resp = call(server, "prompts/get", { name: "boom", apiKey: KEY, arguments: {} });
  assert.equal(resp.error?.code, -32603);
  assert.equal(resp.error?.data.code, "PROMPT_RENDER_FAILED");
});

test("audit subscriptions update on every guarded call until unsubscribed", () => {
  const { server, notifications } = harness();
  initialize(server);
  const id = createTask(server);
  notifications.length = 0;

  assert.equal(subscribe(server, "audit://recent").error, undefined);
  // The subscribe call's own audit record already changed the ring.
  assert.deepEqual(methods(notifications), ["notifications/resources/updated"]);
  assert.deepEqual(notifications[0]?.params, { uri: "audit://recent" });

  tool(server, "task.get", { id });
  assert.equal(notifications.length, 2);

  assert.equal(unsubscribe(server, "audit://recent").error, undefined);
  tool(server, "task.get", { id });
  assert.equal(notifications.length, 2);
});

test("a throwing sink is counted and never blocks the change", () => {
  const { server } = harness(() => {
    throw new Error("transport down");
  });
  initialize(server);
  const id = createTask(server);
  assert.equal(subscribe(server, `task://${id}`).error, undefined);
  const advanced = tool(server, "task.advance", { id, event: "publish" });
  const result = advanced.result as {
    structuredContent: { state: string };
    isError: boolean;
  };
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.state, "OPEN");
  const stats = server.notificationStats();
  assert.equal(stats.sent, 0);
  assert.ok(stats.failed >= 2, `expected counted failures, got ${JSON.stringify(stats)}`);
});

test("a fresh initialize clears subscriptions from the previous session", () => {
  const { server, notifications } = harness();
  initialize(server);
  const id = createTask(server);
  assert.equal(subscribe(server, `task://${id}`).error, undefined);
  assert.deepEqual(server.subscribedResources(), [`task://${id}`]);

  initialize(server);
  assert.deepEqual(server.subscribedResources(), []);
  notifications.length = 0;
  tool(server, "task.advance", { id, event: "publish" });
  assert.deepEqual(notifications, []);
});

test("hub suppresses unsubscribed updates and pre-initialize list changes", () => {
  const received: ServerNotification[] = [];
  const hub = new NotificationHub((n) => received.push(n));
  assert.equal(hub.notifyResourceUpdated("task://task-1"), false);
  assert.equal(hub.notifyListChanged("tools"), false);
  assert.deepEqual(received, []);
  assert.deepEqual(hub.stats(), {
    subscriptions: 0,
    sent: 0,
    failed: 0,
    suppressed: 2,
    progress: 0,
    logLevel: "info",
    logSent: 0,
    logFiltered: 0,
    taskStatus: 0,
    events: { capacity: 256, retained: 0, recorded: 0, evicted: 0, oldestId: null, latestId: 0 },
  });

  hub.setClientReady(true);
  hub.subscribe("task://task-1");
  assert.equal(hub.notifyResourceUpdated("task://task-1"), true);
  assert.equal(hub.notifyListChanged("prompts"), true);
  assert.deepEqual(methods(received), [
    "notifications/resources/updated",
    "notifications/prompts/list_changed",
  ]);
  assert.deepEqual(hub.stats(), {
    subscriptions: 1,
    sent: 2,
    failed: 0,
    suppressed: 2,
    progress: 0,
    logLevel: "info",
    logSent: 0,
    logFiltered: 0,
    taskStatus: 0,
    events: { capacity: 256, retained: 2, recorded: 2, evicted: 0, oldestId: 1, latestId: 2 },
  });
});
