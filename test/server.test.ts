import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer, verifyApiKey, PROTOCOL_VERSION } from "../src/server.js";

const KEY = "test-key-123";

function makeServer(): McpServer {
  return new McpServer({ apiKey: KEY });
}

interface RpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: { code: string } };
}

function call(server: McpServer, message: unknown): RpcResponse {
  const line = typeof message === "string" ? message : JSON.stringify(message);
  const raw = server.handleLine(line);
  assert.notEqual(raw, null, "expected a response");
  return JSON.parse(raw as string) as RpcResponse;
}

function toolCall(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  apiKey: unknown = KEY,
): RpcResponse {
  return call(server, {
    jsonrpc: "2.0",
    id: 99,
    method: "tools/call",
    params: { name, apiKey, arguments: args },
  });
}

function structured(resp: RpcResponse): Record<string, unknown> {
  assert.equal(resp.error, undefined, `unexpected rpc error: ${JSON.stringify(resp.error)}`);
  const result = resp.result as { structuredContent: Record<string, unknown>; isError: boolean };
  assert.equal(result.isError, false);
  return result.structuredContent;
}

test("initialize returns protocol version, capabilities and serverInfo", () => {
  const resp = call(makeServer(), { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(resp.id, 1);
  assert.equal(resp.result?.protocolVersion, PROTOCOL_VERSION);
  // No notification sink is wired in this harness, so the advertised
  // subscribe/listChanged capabilities honestly read false.
  assert.deepEqual(resp.result?.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
    completions: {},
    tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
  });
  assert.deepEqual(resp.result?.serverInfo, { name: "agent-tools-mcp", version: "0.8.0" });
});

test("string ids are echoed verbatim", () => {
  const resp = call(makeServer(), { jsonrpc: "2.0", id: "abc-1", method: "ping" });
  assert.equal(resp.id, "abc-1");
  assert.deepEqual(resp.result, {});
});

test("notifications (no id) are never answered", () => {
  const server = makeServer();
  assert.equal(
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    null,
  );
  assert.equal(server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "ping" })), null);
});

test("tools/list exposes the six tools with input schemas", () => {
  const resp = call(makeServer(), { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = resp.result?.tools as { name: string; inputSchema: { type: string } }[];
  assert.deepEqual(
    tools.map((t) => t.name),
    ["task.create", "task.advance", "task.get", "escrow.quote", "workspace.readText", "settlement.status"],
  );
  for (const tool of tools) assert.equal(tool.inputSchema.type, "object");
});

test("task lifecycle round-trip: create -> advance to PAID -> settled", () => {
  const server = makeServer();
  const created = structured(toolCall(server, "task.create", { title: "Ship it", amountCents: 5000 }));
  assert.equal(created.state, "DRAFT");
  const id = created.id as string;
  for (const event of ["publish", "start", "submit", "approve", "pay"]) {
    structured(toolCall(server, "task.advance", { id, event }));
  }
  const fetched = structured(toolCall(server, "task.get", { id }));
  assert.equal(fetched.state, "PAID");
  assert.equal((fetched.history as unknown[]).length, 6);
  const settlement = structured(toolCall(server, "settlement.status", { taskId: id }));
  assert.equal(settlement.settlement, "settled");
  assert.equal(settlement.amountCents, 5000);
});

test("settlement is payable only after approve, not_payable before", () => {
  const server = makeServer();
  const created = structured(toolCall(server, "task.create", { title: "T", amountCents: 100 }));
  const id = created.id as string;
  assert.equal(structured(toolCall(server, "settlement.status", { taskId: id })).settlement, "not_payable");
  for (const event of ["publish", "start", "submit", "approve"]) {
    structured(toolCall(server, "task.advance", { id, event }));
  }
  assert.equal(structured(toolCall(server, "settlement.status", { taskId: id })).settlement, "payable");
});

test("illegal transition is a tool error and leaves state unchanged", () => {
  const server = makeServer();
  const created = structured(toolCall(server, "task.create", { title: "T", amountCents: 100 }));
  const id = created.id as string;
  const resp = toolCall(server, "task.advance", { id, event: "pay" });
  const result = resp.result as { isError: boolean; structuredContent: { error: { code: string } } };
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, "INVALID_TRANSITION");
  assert.equal(structured(toolCall(server, "task.get", { id })).state, "DRAFT");
});

test("cancel from a non-terminal state works; terminal states reject every event", () => {
  const server = makeServer();
  const created = structured(toolCall(server, "task.create", { title: "T", amountCents: 100 }));
  const id = created.id as string;
  structured(toolCall(server, "task.advance", { id, event: "publish" }));
  const cancelled = structured(toolCall(server, "task.advance", { id, event: "cancel" }));
  assert.equal(cancelled.state, "CANCELLED");
  assert.equal(structured(toolCall(server, "settlement.status", { taskId: id })).settlement, "cancelled");
  const resp = toolCall(server, "task.advance", { id, event: "start" });
  assert.equal((resp.result as { isError: boolean }).isError, true);
});

test("missing API key is rejected and the tool does not run", () => {
  const server = makeServer();
  const resp = call(server, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "task.create", arguments: { title: "Nope", amountCents: 1 } },
  });
  assert.equal(resp.error?.code, -32001);
  assert.equal(resp.error?.data.code, "UNAUTHORIZED");
  assert.equal(server.engine.taskCount(), 0);
});

test("wrong API key is rejected and the tool does not run", () => {
  const server = makeServer();
  const resp = toolCall(server, "task.create", { title: "Nope", amountCents: 1 }, "wrong-key");
  assert.equal(resp.error?.data.code, "UNAUTHORIZED");
  assert.equal(server.engine.taskCount(), 0);
});

test("a server without a configured key rejects every tools/call", () => {
  const server = new McpServer();
  const resp = toolCall(server, "task.create", { title: "Nope", amountCents: 1 }, "anything");
  assert.equal(resp.error?.data.code, "UNAUTHORIZED");
  assert.equal(server.engine.taskCount(), 0);
});

test("initialize and tools/list do not require the API key", () => {
  const server = makeServer();
  assert.equal(call(server, { jsonrpc: "2.0", id: 1, method: "initialize" }).error, undefined);
  assert.equal(call(server, { jsonrpc: "2.0", id: 2, method: "tools/list" }).error, undefined);
});

test("unknown tool returns UNKNOWN_TOOL", () => {
  const resp = toolCall(makeServer(), "task.delete", {});
  assert.equal(resp.error?.code, -32002);
  assert.equal(resp.error?.data.code, "UNKNOWN_TOOL");
});

test("unknown method returns METHOD_NOT_FOUND", () => {
  const resp = call(makeServer(), { jsonrpc: "2.0", id: 4, method: "resources/frobnicate" });
  assert.equal(resp.error?.code, -32601);
  assert.equal(resp.error?.data.code, "METHOD_NOT_FOUND");
});

test("malformed JSON returns PARSE_ERROR and the server keeps working", () => {
  const server = makeServer();
  const bad = call(server, "{not json");
  assert.equal(bad.error?.code, -32700);
  assert.equal(bad.error?.data.code, "PARSE_ERROR");
  assert.equal(bad.id, null);
  const good = call(server, { jsonrpc: "2.0", id: 5, method: "ping" });
  assert.deepEqual(good.result, {});
});

test("non-object and batch payloads return INVALID_REQUEST", () => {
  const server = makeServer();
  assert.equal(call(server, "42").error?.data.code, "INVALID_REQUEST");
  assert.equal(call(server, [{ jsonrpc: "2.0", id: 1, method: "ping" }]).error?.data.code, "INVALID_REQUEST");
  assert.equal(call(server, { id: 1, method: "ping" }).error?.data.code, "INVALID_REQUEST");
});

test("argument shape errors return INVALID_PARAMS", () => {
  const server = makeServer();
  const cases: [string, Record<string, unknown>][] = [
    ["task.create", { amountCents: 100 }],
    ["task.create", { title: "T", amountCents: 10.5 }],
    ["task.create", { title: "T", amountCents: "100" }],
    ["task.create", { title: "T", amountCents: 100, bogus: true }],
    ["task.advance", { id: "task-1", event: "explode" }],
    ["task.get", {}],
    ["escrow.quote", { amountCents: 100, feeBps: 2.5 }],
  ];
  for (const [name, args] of cases) {
    const resp = toolCall(server, name, args);
    assert.equal(resp.error?.code, -32602, `${name} ${JSON.stringify(args)}`);
    assert.equal(resp.error?.data.code, "INVALID_PARAMS");
  }
});

test("domain validation errors surface as tool errors with named codes", () => {
  const server = makeServer();
  const negative = toolCall(server, "task.create", { title: "T", amountCents: -5 });
  const negResult = negative.result as { isError: boolean; structuredContent: { error: { code: string } } };
  assert.equal(negResult.isError, true);
  assert.equal(negResult.structuredContent.error.code, "VALIDATION");
  const missing = toolCall(server, "task.get", { id: "task-404" });
  const missResult = missing.result as { isError: boolean; structuredContent: { error: { code: string } } };
  assert.equal(missResult.structuredContent.error.code, "NOT_FOUND");
});

test("escrow.quote: fee math with ceiling to the next cent", () => {
  const server = makeServer();
  const q = structured(toolCall(server, "escrow.quote", { amountCents: 10000, feeBps: 250 }));
  assert.equal(q.feeCents, 250);
  assert.equal(q.totalCents, 10250);
  // 1 cent at 1bp: exact fee is 0.0001 cents, ceiling rounds it to 1.
  const tiny = structured(toolCall(server, "escrow.quote", { amountCents: 1, feeBps: 1 }));
  assert.equal(tiny.feeCents, 1);
  assert.equal(tiny.totalCents, 2);
  // Default fee is 250bps.
  const dflt = structured(toolCall(server, "escrow.quote", { amountCents: 4000 }));
  assert.equal(dflt.feeBps, 250);
  assert.equal(dflt.feeCents, 100);
});

test("returned tasks are defensive copies", () => {
  const server = makeServer();
  const created = structured(toolCall(server, "task.create", { title: "T", amountCents: 100 }));
  (created.history as unknown[]).push({ seq: 99 });
  created.state = "PAID";
  const fetched = structured(toolCall(server, "task.get", { id: created.id }));
  assert.equal(fetched.state, "DRAFT");
  assert.equal((fetched.history as unknown[]).length, 1);
});

test("verifyApiKey: exact match only, empty never matches", () => {
  assert.equal(verifyApiKey("abc", "abc"), true);
  assert.equal(verifyApiKey("abc", "abd"), false);
  assert.equal(verifyApiKey("abc", "abcd"), false);
  assert.equal(verifyApiKey("abc", ""), false);
  assert.equal(verifyApiKey("abc", undefined), false);
  assert.equal(verifyApiKey("abc", 42), false);
  assert.equal(verifyApiKey(undefined, "abc"), false);
  assert.equal(verifyApiKey("", ""), false);
});
