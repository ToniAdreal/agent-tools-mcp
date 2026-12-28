import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import { InvalidCursorError, decodeCursor, encodeCursor, paginate } from "../src/pagination.js";
import { promptArgumentCandidates, resourceTemplateCandidates } from "../src/surface.js";

const KEY = "pagination-test-key";

interface RpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data: { code: string; category?: string } };
}

function call(server: McpServer, method: string, params?: unknown): RpcResponse {
  const raw = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }));
  assert.notEqual(raw, null, "expected a response");
  return JSON.parse(raw as string) as RpcResponse;
}

function createTask(server: McpServer, title: string): string {
  const resp = call(server, "tools/call", {
    name: "task.create",
    apiKey: KEY,
    arguments: { title, amountCents: 100 },
  });
  assert.equal(resp.error, undefined);
  return (resp.result?.structuredContent as { id: string }).id;
}

/** Page through a list method to exhaustion, returning every item. */
function pageAll<T>(
  server: McpServer,
  method: string,
  field: string,
  baseParams: Record<string, unknown>,
  pageSize: number,
): { items: T[]; pages: number } {
  const items: T[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const resp = call(server, method, {
      ...baseParams,
      pageSize,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    assert.equal(resp.error, undefined, `page failed: ${JSON.stringify(resp.error)}`);
    items.push(...(resp.result?.[field] as T[]));
    cursor = resp.result?.nextCursor as string | undefined;
    pages += 1;
    assert.ok(pages < 50, "pagination did not terminate");
  } while (cursor !== undefined);
  return { items, pages };
}

function completionOf(resp: RpcResponse): { values: string[]; total: number; hasMore: boolean } {
  assert.equal(resp.error, undefined, `unexpected rpc error: ${JSON.stringify(resp.error)}`);
  return resp.result?.completion as { values: string[]; total: number; hasMore: boolean };
}

test("tools/list pages through the full set with no duplicates or omissions", () => {
  const server = new McpServer({ apiKey: KEY });
  const { items, pages } = pageAll<{ name: string }>(server, "tools/list", "tools", {}, 2);
  assert.equal(pages, 3);
  assert.deepEqual(
    items.map((t) => t.name),
    ["task.create", "task.advance", "task.get", "escrow.quote", "workspace.readText", "settlement.status"],
  );
});

test("resources/templates/list and prompts/list paginate the same way", () => {
  const server = new McpServer({ apiKey: KEY });
  const templates = pageAll<{ uriTemplate: string }>(
    server,
    "resources/templates/list",
    "resourceTemplates",
    {},
    2,
  );
  assert.deepEqual(
    templates.items.map((t) => t.uriTemplate),
    ["task://{taskId}", "settlement://{taskId}", "audit://recent/{limit}"],
  );
  const prompts = pageAll<{ name: string }>(server, "prompts/list", "prompts", {}, 1);
  assert.equal(prompts.pages, 2);
  assert.deepEqual(
    prompts.items.map((p) => p.name),
    ["dispute-brief", "task-acceptance-checklist"],
  );
});

test("resources/list pages over live engine data and the last page omits nextCursor", () => {
  const server = new McpServer({ apiKey: KEY });
  const ids = [createTask(server, "One"), createTask(server, "Two"), createTask(server, "Three")];
  const { items, pages } = pageAll<{ uri: string }>(
    server,
    "resources/list",
    "resources",
    { apiKey: KEY },
    3,
  );
  assert.equal(pages, 3); // 3 tasks + 3 settlements + audit = 7 items
  assert.deepEqual(
    items.map((r) => r.uri),
    [
      ...ids.map((id) => `task://${id}`),
      ...ids.map((id) => `settlement://${id}`),
      "audit://recent",
    ],
  );
  const single = call(server, "resources/list", { apiKey: KEY });
  assert.equal(single.result?.nextCursor, undefined);
});

test("an oversized pageSize is clamped to the configured maximum", () => {
  const server = new McpServer({ apiKey: KEY, maxPageSize: 2 });
  const resp = call(server, "tools/list", { pageSize: 999 });
  assert.equal(resp.error, undefined);
  assert.equal((resp.result?.tools as unknown[]).length, 2);
  assert.equal(typeof resp.result?.nextCursor, "string");
  // The configured maximum is also the default page size.
  const byDefault = call(server, "tools/list");
  assert.equal((byDefault.result?.tools as unknown[]).length, 2);
});

test("a tampered cursor is rejected fail-closed with INVALID_CURSOR (-32602)", () => {
  const server = new McpServer({ apiKey: KEY });
  const first = call(server, "tools/list", { pageSize: 2 });
  const cursor = first.result?.nextCursor as string;
  // Rewrite the fingerprint inside the opaque cursor.
  const payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  payload.f = "0000000000000000";
  const tampered = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const resp = call(server, "tools/list", { cursor: tampered, pageSize: 2 });
  assert.equal(resp.error?.code, -32602);
  assert.equal(resp.error?.data.code, "INVALID_CURSOR");
  assert.equal(resp.error?.data.category, "INVALID_ARGUMENTS");
  // Garbage that is not a cursor at all is rejected the same way.
  for (const bad of ["not-a-cursor!!", "", Buffer.from("hello").toString("base64url")]) {
    const rejected = call(server, "tools/list", { cursor: bad });
    assert.equal(rejected.error?.code, -32602, `cursor ${JSON.stringify(bad)}`);
    assert.equal(rejected.error?.data.code, "INVALID_CURSOR");
  }
});

test("a cursor replayed against a different list method is rejected", () => {
  const server = new McpServer({ apiKey: KEY });
  const cursor = call(server, "tools/list", { pageSize: 2 }).result?.nextCursor as string;
  const resp = call(server, "prompts/list", { cursor, pageSize: 1 });
  assert.equal(resp.error?.code, -32602);
  assert.equal(resp.error?.data.code, "INVALID_CURSOR");
});

test("a cursor issued before the list changed is rejected, not silently shifted", () => {
  const server = new McpServer({ apiKey: KEY });
  createTask(server, "One");
  const first = call(server, "resources/list", { apiKey: KEY, pageSize: 1 });
  const cursor = first.result?.nextCursor as string;
  createTask(server, "Two"); // the list grows between pages
  const resp = call(server, "resources/list", { apiKey: KEY, cursor, pageSize: 1 });
  assert.equal(resp.error?.code, -32602);
  assert.equal(resp.error?.data.code, "INVALID_CURSOR");
  // The rejection is audited under the existing taxonomy.
  const record = server.auditEntries().at(-1);
  assert.equal(record?.action, "RESOURCE_READ");
  assert.equal(record?.tool, "resources/list");
  assert.equal(record?.outcome, "INVALID_ARGUMENTS");
  assert.equal(record?.errorCode, "INVALID_CURSOR");
});

test("invalid page params are INVALID_PARAMS, never a guessed page", () => {
  const server = new McpServer({ apiKey: KEY });
  for (const params of [
    { pageSize: 0 },
    { pageSize: -1 },
    { pageSize: 1.5 },
    { pageSize: "2" },
    { cursor: 42 },
    { bogus: true },
  ]) {
    const resp = call(server, "tools/list", params);
    assert.equal(resp.error?.code, -32602, JSON.stringify(params));
    assert.equal(resp.error?.data.code, "INVALID_PARAMS");
  }
  assert.throws(() => new McpServer({ maxPageSize: 0 }), /maxPageSize/);
  assert.throws(() => new McpServer({ maxCompletionValues: 101 }), /maxCompletionValues/);
});

test("paginate/decodeCursor units: offset round-trip and out-of-range rejection", () => {
  const items = ["a", "b", "c"];
  assert.equal(decodeCursor("tools/list", items, encodeCursor("tools/list", items, 2)), 2);
  assert.throws(
    () => decodeCursor("tools/list", items, encodeCursor("tools/list", items, 99)),
    InvalidCursorError,
  );
  const page = paginate("tools/list", items, { pageSize: 10, maxPageSize: 2 });
  assert.deepEqual(page.items, ["a", "b"]);
  assert.equal(typeof page.nextCursor, "string");
});

test("initialize declares completions and the method answers (capability consistency)", () => {
  const server = new McpServer({ apiKey: KEY });
  const init = call(server, "initialize", {});
  const capabilities = init.result?.capabilities as Record<string, unknown>;
  assert.deepEqual(Object.keys(capabilities).sort(), [
    "completions",
    "prompts",
    "resources",
    "tasks",
    "tools",
  ]);
  assert.deepEqual(capabilities.completions, {});
  const resp = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "dispute-brief" },
    argument: { name: "focus", value: "" },
  });
  assert.equal(resp.error, undefined);
});

test("prompt argument completion: prefix hit, empty prefix, and no match", () => {
  const server = new McpServer({ apiKey: KEY });
  const complete = (name: string, value: string): RpcResponse =>
    call(server, "completion/complete", {
      apiKey: KEY,
      ref: { type: "ref/prompt", name: "dispute-brief" },
      argument: { name, value },
    });
  assert.deepEqual(completionOf(complete("focus", "late")), {
    values: ["late delivery"],
    total: 1,
    hasMore: false,
  });
  const all = completionOf(complete("focus", ""));
  assert.equal(all.total, 5);
  assert.ok(all.values.includes("quality issue"));
  assert.deepEqual(completionOf(complete("focus", "zzz")), {
    values: [],
    total: 0,
    hasMore: false,
  });
  // taskId completes from tasks that exist right now.
  const id = createTask(server, "One");
  assert.deepEqual(completionOf(complete("taskId", "")).values, [id]);
  assert.deepEqual(completionOf(complete("taskId", id.slice(0, 5))).values, [id]);
  assert.deepEqual(completionOf(complete("taskId", "task-999")).values, []);
});

test("a known prompt argument with no candidate set completes to empty, not invented names", () => {
  const server = new McpServer({ apiKey: KEY });
  const resp = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "task-acceptance-checklist" },
    argument: { name: "reviewer", value: "" },
  });
  assert.deepEqual(completionOf(resp), { values: [], total: 0, hasMore: false });
});

test("resource template variable completion comes from existing resource URI segments", () => {
  const server = new McpServer({ apiKey: KEY });
  const first = createTask(server, "One");
  const second = createTask(server, "Two");
  const complete = (uri: string, name: string, value: string): RpcResponse =>
    call(server, "completion/complete", {
      apiKey: KEY,
      ref: { type: "ref/resource", uri },
      argument: { name, value },
    });
  assert.deepEqual(completionOf(complete("task://{taskId}", "taskId", "")).values, [first, second]);
  assert.deepEqual(completionOf(complete("settlement://{taskId}", "taskId", second)).values, [
    second,
  ]);
  // The only concrete audit resource carries no limit segment.
  assert.deepEqual(completionOf(complete("audit://recent/{limit}", "limit", "")).values, []);
});

test("completion results are capped with total and hasMore", () => {
  const server = new McpServer({ apiKey: KEY, maxCompletionValues: 2 });
  createTask(server, "One");
  createTask(server, "Two");
  createTask(server, "Three");
  const resp = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "dispute-brief" },
    argument: { name: "taskId", value: "" },
  });
  const completion = completionOf(resp);
  assert.equal(completion.values.length, 2);
  assert.equal(completion.total, 3);
  assert.equal(completion.hasMore, true);
});

test("completion requires the API key and is audited under the surface action", () => {
  const server = new McpServer({ apiKey: KEY });
  const denied = call(server, "completion/complete", {
    ref: { type: "ref/prompt", name: "dispute-brief" },
    argument: { name: "focus", value: "late" },
  });
  assert.equal(denied.error?.code, -32001);
  assert.equal(denied.error?.data.code, "UNAUTHORIZED");
  let record = server.auditEntries().at(-1);
  assert.equal(record?.action, "PROMPT_GET");
  assert.equal(record?.tool, "completion:prompt:dispute-brief");
  assert.equal(record?.outcome, "AUTH_FAILED");

  const ok = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/resource", uri: "task://{taskId}" },
    argument: { name: "taskId", value: "" },
  });
  assert.equal(ok.error, undefined);
  record = server.auditEntries().at(-1);
  assert.equal(record?.action, "RESOURCE_READ");
  assert.equal(record?.tool, "completion:resource:task://{taskId}");
  assert.equal(record?.outcome, "SUCCESS");
});

test("completion rejects unknown prompts, arguments, templates, and malformed refs", () => {
  const server = new McpServer({ apiKey: KEY });
  const unknownPrompt = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "nope" },
    argument: { name: "taskId", value: "" },
  });
  assert.equal(unknownPrompt.error?.code, -32002);
  assert.equal(unknownPrompt.error?.data.code, "UNKNOWN_PROMPT");
  assert.equal(server.auditEntries().at(-1)?.outcome, "UNKNOWN_TOOL");

  const cases: unknown[] = [
    { ref: { type: "ref/prompt", name: "dispute-brief" }, argument: { name: "nope", value: "" } },
    { ref: { type: "ref/resource", uri: "task://{taskId}" }, argument: { name: "nope", value: "" } },
    { ref: { type: "ref/resource", uri: "escrow://{id}" }, argument: { name: "id", value: "" } },
    { ref: { type: "ref/tool", name: "task.get" }, argument: { name: "id", value: "" } },
    { ref: { type: "ref/prompt", name: "dispute-brief" } },
    { argument: { name: "taskId", value: "" } },
    {
      ref: { type: "ref/prompt", name: "dispute-brief" },
      argument: { name: "taskId", value: 3 },
    },
    {
      ref: { type: "ref/prompt", name: "dispute-brief" },
      argument: { name: "taskId", value: "" },
      bogus: true,
    },
  ];
  for (const params of cases) {
    const resp = call(server, "completion/complete", { apiKey: KEY, ...(params as object) });
    assert.equal(resp.error?.code, -32602, JSON.stringify(params));
    assert.equal(resp.error?.data.category, "INVALID_ARGUMENTS");
  }
  const unknownTemplate = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/resource", uri: "escrow://{id}" },
    argument: { name: "id", value: "" },
  });
  assert.equal(unknownTemplate.error?.data.code, "UNKNOWN_RESOURCE_TEMPLATE");
});

test("completion accepts a validated context.arguments block", () => {
  const server = new McpServer({ apiKey: KEY });
  const resp = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "dispute-brief" },
    argument: { name: "focus", value: "pay" },
    context: { arguments: { taskId: "task-1" } },
  });
  assert.deepEqual(completionOf(resp).values, ["payment dispute"]);
  const bad = call(server, "completion/complete", {
    apiKey: KEY,
    ref: { type: "ref/prompt", name: "dispute-brief" },
    argument: { name: "focus", value: "pay" },
    context: { arguments: { taskId: 1 } },
  });
  assert.equal(bad.error?.code, -32602);
});

test("candidate-set units distinguish unknown names from empty sets", () => {
  assert.equal(promptArgumentCandidates("nope", "taskId", []), undefined);
  assert.equal(promptArgumentCandidates("dispute-brief", "nope", []), undefined);
  assert.deepEqual(promptArgumentCandidates("task-acceptance-checklist", "reviewer", []), []);
  assert.equal(resourceTemplateCandidates("escrow://{id}", "id", []), undefined);
  assert.equal(resourceTemplateCandidates("task://{taskId}", "nope", []), undefined);
  assert.deepEqual(resourceTemplateCandidates("task://{taskId}", "taskId", []), []);
});
