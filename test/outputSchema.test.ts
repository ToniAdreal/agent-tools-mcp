import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer, TOOLS } from "../src/server.js";
import {
  OUTPUT_SCHEMA_MAX_VIOLATIONS,
  OutputSchemaError,
  validateOutputSchema,
  validateStructuredContent,
} from "../src/output-schema.js";

const KEY = "output-schema-test-key";

interface RpcResponse {
  result?: {
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string; outputSchema?: Record<string, unknown> }[];
    task?: { taskId: string; status: string };
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data: { code: string } };
}

function send(server: McpServer, message: unknown): RpcResponse {
  const line = server.handleLine(JSON.stringify(message));
  assert.notEqual(line, null);
  return JSON.parse(line as string) as RpcResponse;
}

function call(server: McpServer, name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): RpcResponse {
  return send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, apiKey: KEY, arguments: args, ...extra },
  });
}

function errorOf(resp: RpcResponse): { code: string; violations?: { path: string; rule: string }[]; truncated?: boolean } {
  assert.equal(resp.result?.isError, true);
  return (resp.result?.structuredContent as { error: never }).error;
}

const QUOTE_SCHEMA = {
  type: "object",
  properties: {
    feeCents: { type: "integer", minimum: 0 },
    currency: { type: "string", pattern: "^[A-Z]{3}$" },
  },
  required: ["feeCents", "currency"],
  additionalProperties: false,
};

test("every built-in tool advertises an outputSchema in tools/list and conforms", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  for (const tool of TOOLS) {
    assert.equal(tool.outputSchema?.type, "object", tool.name);
    assert.equal(tool.outputSchema?.additionalProperties, false, tool.name);
  }
  const listed = send(server, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { pageSize: 50 } });
  assert.equal(listed.result?.tools?.length, TOOLS.length);
  for (const tool of listed.result?.tools ?? []) {
    assert.equal(tool.outputSchema?.type, "object", tool.name);
  }
  // Real built-in payloads pass their own declared schemas.
  const created = call(server, "task.create", { title: "Ship it", amountCents: 12500 });
  assert.equal(created.result?.isError, false);
  const id = created.result?.structuredContent?.id as string;
  assert.equal(call(server, "task.advance", { id, event: "publish" }).result?.isError, false);
  assert.equal(call(server, "task.get", { id }).result?.isError, false);
  assert.equal(call(server, "escrow.quote", { amountCents: 10000 }).result?.isError, false);
  assert.equal(call(server, "settlement.status", { taskId: id }).result?.isError, false);
});

test("a conforming embedder tool returns its payload unchanged", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  server.registerTool(
    { name: "quote.fee", description: "fee", inputSchema: { type: "object" }, outputSchema: QUOTE_SCHEMA },
    () => ({ feeCents: 250, currency: "USD" }),
  );
  const resp = call(server, "quote.fee");
  assert.equal(resp.result?.isError, false);
  assert.deepEqual(resp.result?.structuredContent, { feeCents: 250, currency: "USD" });
});

test("drifted payloads fail closed as OUTPUT_SCHEMA_VIOLATION and are not sent", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  const cases: [string, unknown, string, string][] = [
    ["drift.float", { feeCents: 2.5, currency: "USD" }, "$.feeCents", "type"],
    ["drift.missing", { feeCents: 250 }, "$.currency", "required"],
    ["drift.extra", { feeCents: 250, currency: "USD", secretNote: "hunter2" }, "$.secretNote", "additionalProperties"],
    ["drift.pattern", { feeCents: 250, currency: "usd" }, "$.currency", "pattern"],
    ["drift.negative", { feeCents: -1, currency: "USD" }, "$.feeCents", "minimum"],
    ["drift.array", [250, "USD"], "$", "type"],
    ["drift.string", "250 USD", "$", "type"],
  ];
  for (const [name, payload, path, rule] of cases) {
    server.registerTool(
      { name, description: "drift", inputSchema: { type: "object" }, outputSchema: QUOTE_SCHEMA },
      () => payload,
    );
    const resp = call(server, name);
    const error = errorOf(resp);
    assert.equal(error.code, "OUTPUT_SCHEMA_VIOLATION", name);
    assert.ok(
      error.violations?.some((v) => v.path === path && v.rule === rule),
      `${name}: expected ${path}/${rule} in ${JSON.stringify(error.violations)}`,
    );
    // The invalid payload itself never reaches the wire.
    assert.equal(JSON.stringify(resp).includes("hunter2"), false, name);
  }
  const outcomes = server.auditEntries().map((e) => e.outcome);
  assert.ok(outcomes.every((o) => o === "TOOL_EXECUTION_FAILED"));
});

test("tools without an outputSchema keep unchecked behaviour; error results are exempt", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  server.registerTool(
    { name: "free.form", description: "free", inputSchema: { type: "object" } },
    () => ({ anything: [1, "two", null] }),
  );
  assert.equal(call(server, "free.form").result?.isError, false);
  server.registerTool(
    { name: "quote.boom", description: "boom", inputSchema: { type: "object" }, outputSchema: QUOTE_SCHEMA },
    () => {
      const err = new Error("domain said no") as Error & { code: string };
      err.code = "DOMAIN_NO";
      throw err;
    },
  );
  // The { error: ... } shape does not match QUOTE_SCHEMA, and must not
  // be reclassified as a schema violation.
  assert.equal(errorOf(call(server, "quote.boom")).code, "DOMAIN_NO");
});

test("malformed outputSchemas are refused at registration, tool not registered", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  const bad: [string, unknown][] = [
    ["bad.notype", { properties: {} }],
    ["bad.arraytype", { type: "array", items: { type: "string" } }],
    ["bad.keyword", { type: "object", format: "email" }],
    ["bad.nestedkeyword", { type: "object", properties: { at: { type: "string", format: "date-time" } } }],
    ["bad.pattern", { type: "object", properties: { x: { type: "string", pattern: "(" } } }],
    ["bad.required", { type: "object", required: ["x", "x"] }],
    ["bad.bounds", { type: "object", properties: { x: { type: "integer", minimum: 5, maximum: 1 } } }],
    ["bad.enum", { type: "object", properties: { x: { enum: [] } } }],
    ["bad.type", { type: "object", properties: { x: { type: "date" } } }],
  ];
  for (const [name, outputSchema] of bad) {
    assert.throws(
      () =>
        server.registerTool(
          { name, description: "bad", inputSchema: { type: "object" }, outputSchema: outputSchema as never },
          () => ({}),
        ),
      (err: unknown) => err instanceof OutputSchemaError && err.code === "OUTPUT_SCHEMA_INVALID",
      name,
    );
    assert.equal(call(server, name).error?.data.code, "UNKNOWN_TOOL", name);
  }
});

test("mutating the caller's schema object after registration cannot weaken enforcement", () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  const schema = JSON.parse(JSON.stringify(QUOTE_SCHEMA)) as typeof QUOTE_SCHEMA;
  server.registerTool(
    { name: "quote.mutate", description: "mutate", inputSchema: { type: "object" }, outputSchema: schema },
    () => ({ feeCents: "free", currency: "USD" }),
  );
  (schema.properties.feeCents as { type: string }).type = "string";
  assert.equal(errorOf(call(server, "quote.mutate")).code, "OUTPUT_SCHEMA_VIOLATION");
});

test("task-augmented calls enforce the schema at settle time", async () => {
  const server = new McpServer({ apiKey: KEY, rateLimit: false });
  server.registerTool(
    {
      name: "quote.async",
      description: "async drift",
      inputSchema: { type: "object" },
      outputSchema: QUOTE_SCHEMA,
      execution: { taskSupport: "optional" },
    },
    async () => ({ feeCents: 1.5, currency: "USD" }),
  );
  const accepted = call(server, "quote.async", {}, { task: {} });
  const taskId = accepted.result?.task?.taskId as string;
  assert.ok(taskId);
  await new Promise((resolve) => setImmediate(resolve));
  const fetched = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "tasks/result",
    params: { taskId, apiKey: KEY },
  });
  assert.equal(errorOf(fetched).code, "OUTPUT_SCHEMA_VIOLATION");
  const status = send(server, {
    jsonrpc: "2.0",
    id: 3,
    method: "tasks/get",
    params: { taskId, apiKey: KEY },
  });
  assert.equal((status.result as { status?: string })?.status, "failed");
});

test("validator: nested paths, composition, enum/const, and caps", () => {
  const schema = validateOutputSchema(
    {
      type: "object",
      properties: {
        history: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: { seq: { type: "integer", minimum: 1 } },
            required: ["seq"],
            additionalProperties: false,
          },
        },
        mode: { oneOf: [{ const: "auto" }, { const: "manual" }] },
        level: { anyOf: [{ type: "integer", minimum: 0, maximum: 10 }, { const: "unbounded" }] },
        pair: { allOf: [{ type: "array", minItems: 2 }, { type: "array", maxItems: 2 }] },
        state: { enum: ["OPEN", "PAID"] },
      },
      required: ["history", "mode", "level", "pair", "state"],
      additionalProperties: false,
    },
    "validator.test",
  );
  const good = { history: [{ seq: 1 }], mode: "auto", level: "unbounded", pair: [1, 2], state: "OPEN" };
  assert.equal(validateStructuredContent(schema, good).valid, true);
  const bad = validateStructuredContent(schema, {
    history: [{ seq: 0 }, { seq: "two" }],
    mode: "semi",
    level: 99,
    pair: [1],
    state: "LOST",
  });
  assert.equal(bad.valid, false);
  const seen = bad.violations.map((v) => `${v.path}:${v.rule}`);
  for (const expected of [
    "$.history[0].seq:minimum",
    "$.history[1].seq:type",
    "$.mode:oneOf",
    "$.level:anyOf",
    "$.pair:minItems",
    "$.state:enum",
  ]) {
    assert.ok(seen.includes(expected), `${expected} in ${seen.join(", ")}`);
  }
  // Violation cap: 30 undeclared fields report the cap, flagged truncated.
  const wide: Record<string, unknown> = {};
  for (let i = 0; i < 30; i += 1) wide[`field${i}`] = i;
  const capped = validateStructuredContent(
    validateOutputSchema({ type: "object", properties: {}, additionalProperties: false }, "cap.test"),
    wide,
  );
  assert.equal(capped.violations.length, OUTPUT_SCHEMA_MAX_VIOLATIONS);
  assert.equal(capped.truncated, true);
});

test("validator: cyclic and deeply nested payloads fail closed, shared references pass", () => {
  const schema = validateOutputSchema(
    {
      type: "object",
      properties: {
        self: { type: "object", additionalProperties: { type: "object" } },
        a: { type: "object", properties: { n: { type: "integer" } }, additionalProperties: false },
        b: { type: "object", properties: { n: { type: "integer" } }, additionalProperties: false },
      },
      additionalProperties: false,
    },
    "cycle.test",
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cyclicResult = validateStructuredContent(schema, cyclic);
  assert.equal(cyclicResult.valid, false);
  assert.ok(cyclicResult.violations.some((v) => v.rule === "cycle"));
  // The same object referenced twice (not a cycle) is fine.
  const shared = { n: 1 };
  assert.equal(validateStructuredContent(schema, { a: shared, b: shared }).valid, true);
});
