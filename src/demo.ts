/**
 * Scripted protocol round-trip against an in-memory server instance:
 * initialize -> tools/list (paginated) -> create (resources
 * list_changed) -> subscribe -> advance to PAID (resources/updated
 * per transition) -> unsubscribe -> settlement ->
 * resources/list/read -> prompts/list/get -> completion/complete ->
 * elicitation (missing task.create fields) -> roots-scoped
 * workspace.readText -> sampling/createMessage -> progress token
 * on a tool call -> logging/setLevel + a failing tool call (error
 * log) -> a cancellation for an unknown id (ignored, counted) ->
 * a task-augmented tool call (handle, poll, result) -> an embedder
 * tool drifting from its declared outputSchema (refused) -> OAuth
 * bearer authorization on a second, OAuth-configured instance
 * (metadata, 401 challenge, insufficient scope, scoped call) ->
 * tool annotations through the client policy gate (read-only
 * auto-allow, destructive approval, undeclared tool untrusted) ->
 * W3C trace context propagation (child span in progress, result,
 * and audit; malformed context named, request still runs) ->
 * idempotency keys (retry replays the recorded result, key reuse
 * with different arguments refused by name).
 * The demo client
 * declares all three client
 * capabilities, answers the server-initiated requests in-process,
 * and prints the server-initiated notifications as they arrive.
 * Run with `npm run demo`.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer, TOOLS } from "./server.js";
import { authorizeToolCall, evaluateToolPolicy } from "./tool-policy.js";

const workspaceDir = mkdtempSync(join(tmpdir(), "agent-tools-mcp-demo-"));
writeFileSync(join(workspaceDir, "notes.txt"), "ship the elicitation demo\n");
const server = new McpServer({
  apiKey: "demo-key",
  // Demo client: prints server-initiated notifications as they arrive.
  clientNotification: (notification) => {
    console.log(`\n> server -> client notification ${notification.method}`);
    console.log(JSON.stringify(notification.params));
  },
  // Demo client: answers the server-initiated elicitation/roots/sampling requests.
  clientRequest: async (method, params) => {
    console.log(`\n> server -> client ${method}`);
    console.log(JSON.stringify(params));
    if (method === "elicitation/create") {
      const answer = { action: "accept", content: { title: "Elicited in the demo", amountCents: 900 } };
      console.log(`< client answer ${JSON.stringify(answer)}`);
      return answer;
    }
    if (method === "roots/list") {
      const answer = { roots: [{ uri: pathToFileURL(workspaceDir).href, name: "demo-workspace" }] };
      console.log(`< client answer ${JSON.stringify(answer)}`);
      return answer;
    }
    if (method === "sampling/createMessage") {
      const answer = {
        role: "assistant",
        model: "demo-model-1",
        stopReason: "endTurn",
        content: { type: "text", text: "The task is paid and settled." },
      };
      console.log(`< client answer ${JSON.stringify(answer)}`);
      return answer;
    }
    throw new Error(`unexpected client request: ${method}`);
  },
});

function send(label: string, message: unknown): Record<string, unknown> {
  const line = typeof message === "string" ? message : JSON.stringify(message);
  const response = server.handleLine(line);
  console.log(`\n> ${label}`);
  console.log(line);
  console.log(`< ${response ?? "(notification, no response)"}`);
  return response === null ? {} : (JSON.parse(response) as Record<string, unknown>);
}

send("initialize", {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: { elicitation: { form: {} }, roots: { listChanged: true }, sampling: {} },
    clientInfo: { name: "demo", version: "0" },
  },
});
send("notifications/initialized", { jsonrpc: "2.0", method: "notifications/initialized" });
const toolsPage = send("tools/list page 1 (pageSize 2)", {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/list",
  params: { pageSize: 2 },
});
send("tools/list page 2 (cursor)", {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/list",
  params: { pageSize: 2, cursor: (toolsPage.result as { nextCursor: string }).nextCursor },
});
const created = send("task.create", {
  jsonrpc: "2.0",
  id: 3,
  method: "tools/call",
  params: {
    name: "task.create",
    apiKey: "demo-key",
    arguments: { title: "Write the MCP demo", amountCents: 12500 },
  },
});
const task = (created.result as { structuredContent: { id: string } }).structuredContent;
send("resources/subscribe task", {
  jsonrpc: "2.0",
  id: 19,
  method: "resources/subscribe",
  params: { uri: `task://${task.id}`, apiKey: "demo-key" },
});
for (const event of ["publish", "start", "submit", "approve", "pay"]) {
  send(`task.advance ${event}`, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "task.advance", apiKey: "demo-key", arguments: { id: task.id, event } },
  });
}
send("resources/unsubscribe task", {
  jsonrpc: "2.0",
  id: 20,
  method: "resources/unsubscribe",
  params: { uri: `task://${task.id}`, apiKey: "demo-key" },
});
send("escrow.quote", {
  jsonrpc: "2.0",
  id: 5,
  method: "tools/call",
  params: { name: "escrow.quote", apiKey: "demo-key", arguments: { amountCents: 12500, feeBps: 250 } },
});
send("settlement.status", {
  jsonrpc: "2.0",
  id: 6,
  method: "tools/call",
  params: { name: "settlement.status", apiKey: "demo-key", arguments: { taskId: task.id } },
});
send("tools/call without a key (rejected)", {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name: "task.get", arguments: { id: task.id } },
});
send("resources/templates/list", { jsonrpc: "2.0", id: 8, method: "resources/templates/list" });
send("resources/list", {
  jsonrpc: "2.0",
  id: 9,
  method: "resources/list",
  params: { apiKey: "demo-key" },
});
send("resources/read task", {
  jsonrpc: "2.0",
  id: 10,
  method: "resources/read",
  params: { uri: `task://${task.id}`, apiKey: "demo-key" },
});
send("resources/read traversal (rejected)", {
  jsonrpc: "2.0",
  id: 11,
  method: "resources/read",
  params: { uri: "task://../audit/recent", apiKey: "demo-key" },
});
send("prompts/list", { jsonrpc: "2.0", id: 12, method: "prompts/list" });
send("prompts/get dispute-brief", {
  jsonrpc: "2.0",
  id: 13,
  method: "prompts/get",
  params: {
    name: "dispute-brief",
    apiKey: "demo-key",
    arguments: { taskId: task.id, focus: "late delivery" },
  },
});
send("prompts/get task-acceptance-checklist", {
  jsonrpc: "2.0",
  id: 14,
  method: "prompts/get",
  params: {
    name: "task-acceptance-checklist",
    apiKey: "demo-key",
    arguments: { taskId: task.id, reviewer: "Ada" },
  },
});

send("completion/complete prompt focus", {
  jsonrpc: "2.0",
  id: 15,
  method: "completion/complete",
  params: {
    apiKey: "demo-key",
    ref: { type: "ref/prompt", name: "dispute-brief" },
    argument: { name: "focus", value: "late" },
  },
});
send("completion/complete resource template taskId", {
  jsonrpc: "2.0",
  id: 16,
  method: "completion/complete",
  params: {
    apiKey: "demo-key",
    ref: { type: "ref/resource", uri: "task://{taskId}" },
    argument: { name: "taskId", value: "" },
  },
});

// Elicitation: task.create with no arguments prompts the user for the
// missing fields (handleLineAsync), then runs through the normal path.
const elicitedLine = JSON.stringify({
  jsonrpc: "2.0",
  id: 17,
  method: "tools/call",
  params: { name: "task.create", apiKey: "demo-key", arguments: {} },
});
console.log("\n> task.create with missing fields (elicits title + amountCents)");
console.log(elicitedLine);
console.log(`< ${await server.handleLineAsync(elicitedLine)}`);

// Roots: fetch the declared workspace, then read inside it.
console.log("\n> roots/list (server-initiated)");
console.log(`< ${JSON.stringify(await server.listRoots())}`);
send("workspace.readText notes.txt", {
  jsonrpc: "2.0",
  id: 18,
  method: "tools/call",
  params: { name: "workspace.readText", apiKey: "demo-key", arguments: { path: "notes.txt" } },
});

// Sampling: ask the client's model to summarize the settled task.
console.log("\n> sampling/createMessage (server-initiated)");
console.log(
  `< ${JSON.stringify(
    await server.sample({
      messages: [
        { role: "user", content: { type: "text", text: "Summarize the settled task in one line." } },
      ],
      maxTokens: 128,
      modelPreferences: { intelligencePriority: 0.8, costPriority: 0.2 },
    }),
  )}`,
);

// Progress: a progressToken in params._meta opts this call into
// notifications/progress (executing -> completed, monotonic).
send("escrow.quote with progressToken", {
  jsonrpc: "2.0",
  id: 19,
  method: "tools/call",
  params: {
    name: "escrow.quote",
    apiKey: "demo-key",
    arguments: { amountCents: 10000 },
    _meta: { progressToken: "demo-quote-1" },
  },
});

// Logging: the client sets the severity threshold, then a failing
// tool call emits a structured notifications/message at error.
// Below-threshold records are filtered and counted, never sent.
send("logging/setLevel warning", {
  jsonrpc: "2.0",
  id: 20,
  method: "logging/setLevel",
  params: { level: "warning" },
});
send("task.get (unknown id, logs at error)", {
  jsonrpc: "2.0",
  id: 21,
  method: "tools/call",
  params: { name: "task.get", apiKey: "demo-key", arguments: { id: "task-999" } },
});
console.log(
  `\n> log threshold ${server.logLevel()}, stats ${JSON.stringify(server.notificationStats())}`,
);

// Cancellation: cancelling an id that is not in flight is ignored
// and counted; cancelling an in-flight elicitation wait stops the
// tool before execution and suppresses its response.
send("notifications/cancelled (unknown id)", {
  jsonrpc: "2.0",
  method: "notifications/cancelled",
  params: { requestId: 999, reason: "demo" },
});
console.log(`\n> cancellation stats ${JSON.stringify(server.cancellationStats())}`);

// Long-running tasks: params.task on tools/call returns a handle
// immediately; the client polls tasks/get and replays the stored
// outcome with tasks/result (which never blocks: TASK_NOT_READY
// while working). Terminal transitions also push
// notifications/tasks/status.
const taskCreated = send("escrow.quote as a long-running task (params.task)", {
  jsonrpc: "2.0",
  id: 22,
  method: "tools/call",
  params: {
    name: "escrow.quote",
    apiKey: "demo-key",
    arguments: { amountCents: 25000 },
    task: { ttl: 60000 },
  },
});
const mcpTask = (taskCreated.result as { task: { taskId: string } }).task;
send("tasks/result while working (TASK_NOT_READY, never blocks)", {
  jsonrpc: "2.0",
  id: 23,
  method: "tasks/result",
  params: { taskId: mcpTask.taskId, apiKey: "demo-key" },
});
await new Promise((resolve) => setImmediate(resolve));
send("tasks/get after settle", {
  jsonrpc: "2.0",
  id: 24,
  method: "tasks/get",
  params: { taskId: mcpTask.taskId, apiKey: "demo-key" },
});
send("tasks/result replays the stored outcome", {
  jsonrpc: "2.0",
  id: 25,
  method: "tasks/result",
  params: { taskId: mcpTask.taskId, apiKey: "demo-key" },
});
console.log(`\n> task stats ${JSON.stringify(server.taskStats())}`);

// Output schemas: an embedder tool declares the structuredContent
// shape it promises; a handler that drifts (float cents here) fails
// closed as OUTPUT_SCHEMA_VIOLATION and the payload is not sent.
server.registerTool(
  {
    name: "quote.fee",
    description: "Demo fee quote with a declared outputSchema",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        feeCents: { type: "integer", minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["feeCents", "currency"],
      additionalProperties: false,
    },
  },
  () => ({ feeCents: 2.5, currency: "USD" }),
);
send("quote.fee (drifts from its outputSchema, refused)", {
  jsonrpc: "2.0",
  id: 26,
  method: "tools/call",
  params: { name: "quote.fee", apiKey: "demo-key", arguments: {} },
});

// OAuth bearer authorization: a second instance configured as an
// OAuth resource server. The embedder's validateToken callback
// stands in for JWT verification / introspection against a real IdP.
const oauthServer = new McpServer({
  oauth: {
    resource: "https://mcp.example.com/mcp",
    authorizationServers: ["https://auth.example.com"],
    scopesSupported: ["task:read", "task:write", "escrow:quote", "workspace:read"],
    validateToken: (token) =>
      token === "demo-read-token"
        ? {
            principal: "demo-agent",
            audience: "https://mcp.example.com/mcp",
            expiresAtMs: Date.now() + 3600_000,
            scopes: ["task:read"],
            issuer: "https://auth.example.com",
          }
        : token === "demo-write-token"
          ? {
              principal: "demo-agent",
              audience: "https://mcp.example.com/mcp",
              expiresAtMs: Date.now() + 3600_000,
              scopes: ["task:read", "task:write"],
              issuer: "https://auth.example.com",
            }
          : null,
  },
});
console.log("\n> OAuth protected-resource metadata (RFC 9728)");
console.log(JSON.stringify(oauthServer.protectedResourceMetadata()));
console.log("\n> OAuth authorize with no token (401 challenge)");
console.log(JSON.stringify(oauthServer.authorizeHttpRequest(undefined, ["task:write"])));
const oauthCall = (label: string, authorization: string): void => {
  const line = JSON.stringify({
    jsonrpc: "2.0",
    id: 27,
    method: "tools/call",
    params: { name: "task.create", arguments: { title: "OAuth task", amountCents: 700 } },
  });
  console.log(`\n> ${label}`);
  console.log(line);
  console.log(`< ${oauthServer.handleLine(line, { authorization })}`);
};
oauthCall("task.create with a read-only token (INSUFFICIENT_SCOPE)", "Bearer demo-read-token");
oauthCall("task.create with a task:write token", "Bearer demo-write-token");
console.log("\n> OAuth audit records (principal and scope verdict, never the token)");
process.stdout.write(oauthServer.exportAuditNdjson());

console.log("\n> audit log (NDJSON export; key fingerprints only, never the key)");
process.stdout.write(server.exportAuditNdjson());

console.log("\n> client policy gate over tool annotations");
for (const tool of TOOLS) {
  const decision = evaluateToolPolicy(tool);
  console.log(`${tool.name}: ${decision.decision} (${decision.reasons.join(", ")})`);
}
console.log(
  `undeclared.tool: ${evaluateToolPolicy({ name: "undeclared.tool" }).decision} (missing annotations are untrusted, never safe)`,
);
const advance = TOOLS.find((t) => t.name === "task.advance") as (typeof TOOLS)[number];
console.log(
  `authorize task.advance without an approval callback: allowed=${(await authorizeToolCall(advance)).allowed}`,
);
console.log(
  `authorize task.advance with approval: allowed=${(await authorizeToolCall(advance, {}, () => true)).allowed}`,
);

send("escrow.quote inside a caller trace (W3C traceparent in _meta)", {
  jsonrpc: "2.0",
  id: 28,
  method: "tools/call",
  params: {
    name: "escrow.quote",
    apiKey: "demo-key",
    arguments: { amountCents: 10000 },
    _meta: {
      progressToken: "quote-traced",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      tracestate: "vendor-a=abc",
    },
  },
});
send("escrow.quote with a malformed traceparent (named, still runs)", {
  jsonrpc: "2.0",
  id: 29,
  method: "tools/call",
  params: {
    name: "escrow.quote",
    apiKey: "demo-key",
    arguments: { amountCents: 10000 },
    _meta: { traceparent: "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
  },
});
console.log("\n> trace audit records (traceId/spanId link the call into the caller trace)");
for (const entry of server.auditEntries().slice(-2)) console.log(JSON.stringify(entry));

// Idempotency keys: a retry with the same key and arguments
// replays the recorded result instead of creating a second task;
// the same key with different arguments is refused by name.
send("task.create with an idempotency key", {
  jsonrpc: "2.0",
  id: 30,
  method: "tools/call",
  params: {
    name: "task.create",
    apiKey: "demo-key",
    arguments: { title: "Charge once", amountCents: 4200 },
    _meta: { idempotencyKey: "demo-charge-1" },
  },
});
send("task.create retry, same key and arguments (replayed, no second task)", {
  jsonrpc: "2.0",
  id: 31,
  method: "tools/call",
  params: {
    name: "task.create",
    apiKey: "demo-key",
    arguments: { title: "Charge once", amountCents: 4200 },
    _meta: { idempotencyKey: "demo-charge-1" },
  },
});
send("task.create, same key but different arguments (IDEMPOTENCY_KEY_REUSE)", {
  jsonrpc: "2.0",
  id: 32,
  method: "tools/call",
  params: {
    name: "task.create",
    apiKey: "demo-key",
    arguments: { title: "Charge twice", amountCents: 4200 },
    _meta: { idempotencyKey: "demo-charge-1" },
  },
});
console.log(`\n> idempotency stats ${JSON.stringify(server.idempotencyStats())}`);
console.log("> idempotency audit records (key fingerprint only, never the key)");
for (const entry of server.auditEntries().slice(-3)) console.log(JSON.stringify(entry));

// Metrics: the same audit stream aggregated per tool. The replayed
// task.create above counts as kind="replayed" and stays out of the
// latency histogram; exposition is Prometheus text for /metrics.
console.log("\n> metrics snapshot (per-tool calls, error rate, latency)");
console.log(JSON.stringify(server.metricsSnapshot()));
console.log("> prometheus exposition (excerpt)");
for (const line of server.exportMetricsPrometheus().split("\n")) {
  if (line.includes('tool="task.create"') || line.startsWith("mcp_metrics")) console.log(line);
}
