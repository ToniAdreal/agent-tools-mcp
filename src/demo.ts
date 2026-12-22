/**
 * Scripted protocol round-trip against an in-memory server instance:
 * initialize -> tools/list (paginated) -> create -> advance to PAID ->
 * settlement -> resources/list/read -> prompts/list/get ->
 * completion/complete.
 * Run with `npm run demo`.
 */
import { McpServer } from "./server.js";

const server = new McpServer({ apiKey: "demo-key" });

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
  params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "demo", version: "0" } },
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
for (const event of ["publish", "start", "submit", "approve", "pay"]) {
  send(`task.advance ${event}`, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "task.advance", apiKey: "demo-key", arguments: { id: task.id, event } },
  });
}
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

console.log("\n> audit log (NDJSON export; key fingerprints only, never the key)");
process.stdout.write(server.exportAuditNdjson());
