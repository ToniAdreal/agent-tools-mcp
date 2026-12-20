/**
 * Scripted protocol round-trip against an in-memory server instance:
 * initialize -> tools/list -> create -> advance to PAID -> settlement.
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
send("tools/list", { jsonrpc: "2.0", id: 2, method: "tools/list" });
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

console.log("\n> audit log (NDJSON export; key fingerprints only, never the key)");
process.stdout.write(server.exportAuditNdjson());
