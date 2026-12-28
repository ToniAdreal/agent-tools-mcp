import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer, RESOURCE_NOT_FOUND_CODE } from "../src/server.js";
import { AgentToolsEngine } from "../src/engine.js";
import {
  PROMPTS,
  ResourceUriError,
  parseResourceUri,
  renderAcceptanceChecklist,
  renderDisputeBrief,
} from "../src/surface.js";
import { fingerprintApiKey } from "../src/audit.js";

const KEY = "surface-test-key-789";

interface RpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: { code: string; category?: string; retryAfterMs?: number } };
}

function call(server: McpServer, method: string, params?: unknown): RpcResponse {
  const raw = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 11, method, params }));
  assert.notEqual(raw, null, "expected a response");
  return JSON.parse(raw as string) as RpcResponse;
}

function toolCall(server: McpServer, name: string, args: Record<string, unknown>): RpcResponse {
  return call(server, "tools/call", { name, apiKey: KEY, arguments: args });
}

function structured(resp: RpcResponse): Record<string, unknown> {
  assert.equal(resp.error, undefined, `unexpected rpc error: ${JSON.stringify(resp.error)}`);
  const result = resp.result as { structuredContent: Record<string, unknown>; isError: boolean };
  assert.equal(result.isError, false);
  return result.structuredContent;
}

function makeServer(): McpServer {
  return new McpServer({ apiKey: KEY });
}

function createTask(server: McpServer, title = "Ship the launch post", amountCents = 12500): string {
  return structured(toolCall(server, "task.create", { title, amountCents })).id as string;
}

function readResource(server: McpServer, uri: string, apiKey: unknown = KEY): RpcResponse {
  return call(server, "resources/read", { uri, apiKey });
}

function resourceText(resp: RpcResponse): { uri: string; mimeType: string; payload: Record<string, unknown> } {
  assert.equal(resp.error, undefined, `unexpected rpc error: ${JSON.stringify(resp.error)}`);
  const contents = resp.result?.contents as { uri: string; mimeType: string; text: string }[];
  assert.equal(contents.length, 1);
  const first = contents[0] as (typeof contents)[0];
  return { uri: first.uri, mimeType: first.mimeType, payload: JSON.parse(first.text) as Record<string, unknown> };
}

function getPrompt(server: McpServer, name: string, args: Record<string, unknown>, apiKey: unknown = KEY): RpcResponse {
  return call(server, "prompts/get", { name, apiKey, arguments: args });
}

function promptText(resp: RpcResponse): string {
  assert.equal(resp.error, undefined, `unexpected rpc error: ${JSON.stringify(resp.error)}`);
  const messages = resp.result?.messages as { role: string; content: { type: string; text: string } }[];
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, "user");
  assert.equal(messages[0]?.content.type, "text");
  return messages[0]?.content.text as string;
}

test("capability declaration matches the implemented method set", () => {
  const server = makeServer();
  const init = call(server, "initialize", {});
  const capabilities = init.result?.capabilities as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(capabilities).sort(), ["completions", "prompts", "resources", "tasks", "tools"]);
  // This harness wires no notification sink, so subscribe is
  // advertised unavailable and the method fails closed to match.
  assert.equal(capabilities.resources?.subscribe, false);
  assert.equal(capabilities.resources?.listChanged, false);
  assert.equal(call(server, "tools/list").error, undefined);
  assert.equal(call(server, "resources/templates/list").error, undefined);
  assert.equal(call(server, "prompts/list").error, undefined);
  const subscribe = call(server, "resources/subscribe", { uri: "task://task-1", apiKey: KEY });
  assert.equal(subscribe.error?.code, -32005);
  assert.equal(subscribe.error?.data.code, "SUBSCRIPTIONS_UNAVAILABLE");
});

test("resources/templates/list exposes the three URI templates without auth", () => {
  const resp = call(makeServer(), "resources/templates/list");
  assert.equal(resp.error, undefined);
  const templates = resp.result?.resourceTemplates as { uriTemplate: string; mimeType: string }[];
  assert.deepEqual(
    templates.map((t) => t.uriTemplate),
    ["task://{taskId}", "settlement://{taskId}", "audit://recent/{limit}"],
  );
  for (const template of templates) assert.equal(template.mimeType, "application/json");
});

test("resources/list requires auth and is audited as RESOURCE_READ", () => {
  const server = makeServer();
  createTask(server);
  const denied = call(server, "resources/list", {});
  assert.equal(denied.error?.code, -32001);
  assert.equal(denied.error?.data.code, "UNAUTHORIZED");
  const record = server.auditEntries().at(-1);
  assert.equal(record?.action, "RESOURCE_READ");
  assert.equal(record?.tool, "resources/list");
  assert.equal(record?.outcome, "AUTH_FAILED");
  assert.equal(record?.keyFingerprint, "none");
});

test("resources/list enumerates concrete task, settlement, and audit resources", () => {
  const server = makeServer();
  const first = createTask(server, "One", 100);
  const second = createTask(server, "Two", 200);
  const resp = call(server, "resources/list", { apiKey: KEY });
  assert.equal(resp.error, undefined);
  const resources = resp.result?.resources as { uri: string; name: string; mimeType: string }[];
  assert.deepEqual(
    resources.map((r) => r.uri),
    [`task://${first}`, `task://${second}`, `settlement://${first}`, `settlement://${second}`, "audit://recent"],
  );
  for (const resource of resources) assert.equal(resource.mimeType, "application/json");
  // A fresh server lists only the audit view.
  const empty = call(makeServer(), "resources/list", { apiKey: KEY });
  const emptyResources = empty.result?.resources as { uri: string }[];
  assert.deepEqual(emptyResources.map((r) => r.uri), ["audit://recent"]);
});

test("resources/read task round-trip matches the task.get tool view", () => {
  const server = makeServer();
  const id = createTask(server);
  structured(toolCall(server, "task.advance", { id, event: "publish" }));
  const viaTool = structured(toolCall(server, "task.get", { id }));
  const { uri, mimeType, payload } = resourceText(readResource(server, `task://${id}`));
  assert.equal(uri, `task://${id}`);
  assert.equal(mimeType, "application/json");
  assert.deepEqual(payload, viaTool);
});

test("resources/read settlement matches the settlement.status tool view", () => {
  const server = makeServer();
  const id = createTask(server);
  for (const event of ["publish", "start", "submit", "approve"]) {
    structured(toolCall(server, "task.advance", { id, event }));
  }
  const viaTool = structured(toolCall(server, "settlement.status", { taskId: id }));
  const { payload } = resourceText(readResource(server, `settlement://${id}`));
  assert.deepEqual(payload, viaTool);
  assert.equal(payload.settlement, "payable");
});

test("resources/read audit://recent returns fingerprints only and honors the limit", () => {
  const server = makeServer();
  createTask(server, "Secret title", 100);
  const { payload } = resourceText(readResource(server, "audit://recent"));
  const entries = payload.entries as Record<string, unknown>[];
  // The task.create tool call is visible; this read's own record is not
  // (the snapshot is taken before the read appends its audit record).
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.action, "TOOL_CALL");
  assert.equal(entries[0]?.keyFingerprint, fingerprintApiKey(KEY));
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes(KEY), "audit resource must not contain the plaintext key");
  assert.ok(!serialized.includes("Secret title"), "audit resource must not contain argument values");
  assert.equal(payload.capacity, 1000);
  assert.equal(payload.droppedCount, 0);
  const limited = resourceText(readResource(server, "audit://recent/1")).payload;
  assert.equal((limited.entries as unknown[]).length, 1);
  // The first read appended its own RESOURCE_READ record after its snapshot.
  const actions = server.auditEntries().map((e) => e.action);
  assert.deepEqual(actions, ["TOOL_CALL", "RESOURCE_READ", "RESOURCE_READ"]);
});

test("resources/read rejects unknown schemes and traversal URIs fail-closed", () => {
  const server = makeServer();
  const id = createTask(server);
  const badUris = [
    "file:///etc/passwd",
    "https://example.com/task-1",
    "escrow://task-1",
    "task://../audit/recent",
    `task://${id}/../../audit/recent`,
    "task://%2e%2e%2faudit%2frecent",
    "task://task%2d1",
    `task://${id}/extra`,
    `task:///${id}`,
    `task://${id}?verbose=1`,
    `task://${id}#history`,
    "task://task\\1",
    "TASK://task-1",
    "task://",
    "task:// task-1",
    "audit://all",
    "audit://recent/0",
    "audit://recent/1001",
    "audit://recent/007",
    "audit://recent/abc",
    "audit://recent/5/extra",
  ];
  for (const uri of badUris) {
    const resp = readResource(server, uri);
    assert.equal(resp.error?.code, -32602, uri);
    assert.equal(resp.error?.data.code, "INVALID_RESOURCE_URI", uri);
    assert.equal(resp.error?.data.category, "INVALID_ARGUMENTS", uri);
  }
  // Every rejection was audited as an invalid-argument resource read.
  const reads = server.auditEntries().filter((e) => e.action === "RESOURCE_READ");
  assert.equal(reads.length, badUris.length);
  assert.ok(reads.every((e) => e.outcome === "INVALID_ARGUMENTS" && e.errorCode === "INVALID_RESOURCE_URI"));
  // The audit target label carries the scheme only, never the id segment.
  assert.ok(reads.every((e) => e.tool.startsWith("resource:")));
  assert.ok(!JSON.stringify(reads).includes("passwd"));
});

test("resources/read of a well-formed but missing task returns RESOURCE_NOT_FOUND", () => {
  const server = makeServer();
  const resp = readResource(server, "task://task-999");
  assert.equal(resp.error?.code, RESOURCE_NOT_FOUND_CODE);
  assert.equal(resp.error?.data.code, "RESOURCE_NOT_FOUND");
  assert.equal(resp.error?.data.category, "TOOL_EXECUTION_FAILED");
  const record = server.auditEntries().at(-1);
  assert.equal(record?.action, "RESOURCE_READ");
  assert.equal(record?.tool, "resource:task");
  assert.equal(record?.outcome, "TOOL_EXECUTION_FAILED");
  assert.equal(record?.errorCode, "RESOURCE_NOT_FOUND");
});

test("resources/read requires auth before URI parsing and honors the rate limit", () => {
  const server = makeServer();
  // Unauthenticated traversal attempt gets UNAUTHORIZED, not parser detail.
  const denied = readResource(server, "task://../audit/recent", "wrong-key");
  assert.equal(denied.error?.data.code, "UNAUTHORIZED");
  const missing = call(server, "resources/read", { apiKey: KEY });
  assert.equal(missing.error?.data.code, "INVALID_PARAMS");
  assert.equal(server.auditEntries().at(-1)?.tool, "(missing)");

  const limited = new McpServer({ apiKey: KEY, rateLimit: { capacity: 1, refillPerSecond: 0.001 } });
  createTask(limited);
  const overLimit = readResource(limited, "task://task-1");
  assert.equal(overLimit.error?.code, -32003);
  assert.equal(overLimit.error?.data.code, "RATE_LIMITED");
  assert.equal(limited.auditEntries().at(-1)?.outcome, "RATE_LIMITED");
});

test("parseResourceUri parses the three shapes and rejects the rest", () => {
  assert.deepEqual(parseResourceUri("task://task-1"), { kind: "task", taskId: "task-1" });
  assert.deepEqual(parseResourceUri("settlement://task-42"), { kind: "settlement", taskId: "task-42" });
  assert.deepEqual(parseResourceUri("audit://recent"), { kind: "audit-recent", limit: 50 });
  assert.deepEqual(parseResourceUri("audit://recent/1000"), { kind: "audit-recent", limit: 1000 });
  for (const bad of ["", "task-1", "task:/task-1", "task://task.1", "audit://recent/-1", "audit://recent/1.5"]) {
    assert.throws(() => parseResourceUri(bad), ResourceUriError, bad);
  }
});

test("prompts/list exposes both templates with argument schemas", () => {
  const resp = call(makeServer(), "prompts/list");
  assert.equal(resp.error, undefined);
  const prompts = resp.result?.prompts as {
    name: string;
    arguments: { name: string; required: boolean }[];
  }[];
  assert.deepEqual(prompts.map((p) => p.name), ["dispute-brief", "task-acceptance-checklist"]);
  assert.deepEqual(
    prompts[0]?.arguments.map((a) => [a.name, a.required]),
    [
      ["taskId", true],
      ["focus", false],
    ],
  );
  assert.deepEqual(
    prompts[1]?.arguments.map((a) => [a.name, a.required]),
    [
      ["taskId", true],
      ["reviewer", false],
    ],
  );
  assert.deepEqual(prompts.map((p) => p.name), PROMPTS.map((p) => p.name));
});

test("prompts/get dispute-brief renders verbatim from engine state", () => {
  const server = makeServer();
  const id = createTask(server);
  structured(toolCall(server, "task.advance", { id, event: "publish" }));
  structured(toolCall(server, "task.advance", { id, event: "start" }));
  const text = promptText(getPrompt(server, "dispute-brief", { taskId: id, focus: "late delivery" }));
  assert.equal(
    text,
    [
      "Dispute brief for task task-1",
      "Title: Ship the launch post",
      "State: IN_PROGRESS",
      "Amount: 12500 USD cents",
      "Settlement: not_payable",
      "History entries: 3",
      "Next allowed events: submit, cancel",
      "Focus: late delivery",
      "Summarize the dispute, identify the evidence each side must provide, and recommend the next step. Do not assume facts that are not listed above.",
    ].join("\n"),
  );
  // Without the optional focus the Focus line is omitted entirely.
  const bare = promptText(getPrompt(server, "dispute-brief", { taskId: id }));
  assert.ok(!bare.includes("Focus:"));
  const record = server.auditEntries().at(-1);
  assert.equal(record?.action, "PROMPT_GET");
  assert.equal(record?.tool, "dispute-brief");
  assert.equal(record?.outcome, "SUCCESS");
});

test("prompts/get acceptance checklist renders verbatim and tracks state", () => {
  const server = makeServer();
  const id = createTask(server, "Review me", 4000);
  for (const event of ["publish", "start", "submit"]) {
    structured(toolCall(server, "task.advance", { id, event }));
  }
  const text = promptText(getPrompt(server, "task-acceptance-checklist", { taskId: id, reviewer: "Ada" }));
  assert.equal(
    text,
    [
      "Acceptance checklist for task task-1",
      "Title: Review me",
      "Reviewer: Ada",
      "State: IN_REVIEW",
      "Amount: 4000 USD cents",
      "Settlement: not_payable",
      "- Confirm the delivered work matches the task title and scope.",
      "- Confirm the amount matches 4000 USD cents.",
      "- Record the review outcome before any payment is released.",
      "Next allowed events: approve, cancel",
    ].join("\n"),
  );
  for (const event of ["approve", "pay"]) {
    structured(toolCall(server, "task.advance", { id, event }));
  }
  const paid = promptText(getPrompt(server, "task-acceptance-checklist", { taskId: id }));
  assert.ok(paid.includes("Reviewer: unassigned"));
  assert.ok(paid.includes("Settlement: settled"));
  assert.ok(paid.includes("Next allowed events: none (terminal state)"));
});

test("prompt renderers are pure: same state, same text, no engine mutation", () => {
  const engine = new AgentToolsEngine();
  const task = engine.createTask({ title: "Pure", amountCents: 10 });
  const settlement = engine.settlementStatus(task.id);
  assert.equal(renderDisputeBrief(task, settlement, { taskId: task.id }), renderDisputeBrief(task, settlement, { taskId: task.id }));
  assert.equal(
    renderAcceptanceChecklist(task, settlement, { taskId: task.id, reviewer: "Bo" }),
    renderAcceptanceChecklist(task, settlement, { taskId: task.id, reviewer: "Bo" }),
  );
  assert.equal(engine.taskCount(), 1);
  assert.equal(engine.getTask(task.id).history.length, 1);
});

test("prompts/get validates arguments fail-closed", () => {
  const server = makeServer();
  const id = createTask(server);
  const cases: [Record<string, unknown>, string][] = [
    [{}, "missing required argument: taskId"],
    [{ focus: "x" }, "missing required argument: taskId"],
    [{ taskId: 42 }, "argument taskId must be a non-empty string"],
    [{ taskId: "" }, "argument taskId must be a non-empty string"],
    [{ taskId: id, bogus: "x" }, "unknown argument: bogus"],
    [{ taskId: id, focus: "x".repeat(1001) }, "argument focus exceeds 1000 characters"],
  ];
  for (const [args, message] of cases) {
    const resp = getPrompt(server, "dispute-brief", args);
    assert.equal(resp.error?.code, -32602, JSON.stringify(args));
    assert.equal(resp.error?.data.code, "INVALID_PARAMS");
    assert.equal(resp.error?.message, message);
    assert.equal(resp.error?.data.category, "INVALID_ARGUMENTS");
  }
  const nonObject = call(server, "prompts/get", { name: "dispute-brief", apiKey: KEY, arguments: "task-1" });
  assert.equal(nonObject.error?.data.code, "INVALID_PARAMS");
  const gets = server.auditEntries().filter((e) => e.action === "PROMPT_GET");
  assert.ok(gets.every((e) => e.outcome === "INVALID_ARGUMENTS"));
});

test("prompts/get unknown prompt and missing task are named, audited failures", () => {
  const server = makeServer();
  const unknown = getPrompt(server, "summarize-everything", { taskId: "task-1" });
  assert.equal(unknown.error?.code, -32002);
  assert.equal(unknown.error?.data.code, "UNKNOWN_PROMPT");
  assert.equal(unknown.error?.data.category, "UNKNOWN_TOOL");
  assert.equal(server.auditEntries().at(-1)?.outcome, "UNKNOWN_TOOL");
  assert.equal(server.auditEntries().at(-1)?.errorCode, "UNKNOWN_PROMPT");

  const missingTask = getPrompt(server, "dispute-brief", { taskId: "task-999" });
  assert.equal(missingTask.error?.code, RESOURCE_NOT_FOUND_CODE);
  assert.equal(missingTask.error?.data.code, "NOT_FOUND");
  assert.equal(missingTask.error?.data.category, "TOOL_EXECUTION_FAILED");
  assert.equal(server.auditEntries().at(-1)?.outcome, "TOOL_EXECUTION_FAILED");
  assert.equal(server.auditEntries().at(-1)?.errorCode, "NOT_FOUND");

  const noName = call(server, "prompts/get", { apiKey: KEY, arguments: {} });
  assert.equal(noName.error?.data.code, "INVALID_PARAMS");
  assert.equal(server.auditEntries().at(-1)?.tool, "(missing)");
});

test("prompts/get requires auth and never stores argument values in the audit log", () => {
  const server = makeServer();
  const id = createTask(server, "Confidential title", 100);
  const denied = getPrompt(server, "task-acceptance-checklist", { taskId: id, reviewer: "Ada" }, "wrong-key");
  assert.equal(denied.error?.data.code, "UNAUTHORIZED");
  assert.equal(server.auditEntries().at(-1)?.action, "PROMPT_GET");
  assert.equal(server.auditEntries().at(-1)?.outcome, "AUTH_FAILED");

  promptText(getPrompt(server, "task-acceptance-checklist", { taskId: id, reviewer: "Ada Lovelace" }));
  const serialized = JSON.stringify(server.auditEntries());
  assert.ok(!serialized.includes("Ada Lovelace"), "prompt argument values must not be stored");
  assert.ok(!serialized.includes("Confidential title"), "task titles must not be stored");
  assert.ok(!serialized.includes(KEY), "the plaintext key must not be stored");
});

test("audit NDJSON carries the action class for all three surfaces", () => {
  const server = makeServer();
  const id = createTask(server);
  readResource(server, `task://${id}`);
  getPrompt(server, "dispute-brief", { taskId: id });
  const lines = server.exportAuditNdjson().trim().split("\n");
  const parsed = lines.map((line) => JSON.parse(line) as { action: string; tool: string });
  assert.deepEqual(
    parsed.map((p) => [p.action, p.tool]),
    [
      ["TOOL_CALL", "task.create"],
      ["RESOURCE_READ", "resource:task"],
      ["PROMPT_GET", "dispute-brief"],
    ],
  );
});
