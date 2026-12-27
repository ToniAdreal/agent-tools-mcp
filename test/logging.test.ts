import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGGING_UNAVAILABLE_CODE, McpServer } from "../src/server.js";
import type { ServerNotification } from "../src/notifications.js";
import {
  LOG_DATA_MAX_CHARS,
  LOG_LEVELS,
  LogValidationError,
  isLogLevel,
  logSeverity,
  parseSetLevelParams,
  validateLogMessage,
} from "../src/logging.js";

const KEY = "logging-test-key";

interface RpcResponse {
  result?: {
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    capabilities?: Record<string, unknown>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data: { code: string; category?: string } };
}

function harness(
  options: {
    sink?: boolean;
    clientRequest?: (method: string, params: unknown) => Promise<unknown>;
  } = {},
): { server: McpServer; notifications: ServerNotification[] } {
  const notifications: ServerNotification[] = [];
  const server = new McpServer({
    apiKey: KEY,
    ...(options.sink === false
      ? {}
      : { clientNotification: (n: ServerNotification) => notifications.push(n) }),
    ...(options.clientRequest !== undefined
      ? { clientRequest: options.clientRequest }
      : {}),
  });
  return { server, notifications };
}

function send(server: McpServer, message: unknown): RpcResponse | null {
  const raw = server.handleLine(JSON.stringify(message));
  return raw === null ? null : (JSON.parse(raw) as RpcResponse);
}

function initialize(server: McpServer, capabilities: unknown = {}): RpcResponse {
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities, clientInfo: { name: "t", version: "0" } },
  });
  assert.notEqual(resp, null);
  return resp as RpcResponse;
}

function setLevel(server: McpServer, level: unknown): RpcResponse {
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 2,
    method: "logging/setLevel",
    params: { level },
  });
  assert.notEqual(resp, null);
  return resp as RpcResponse;
}

function logRecords(notifications: ServerNotification[]): Record<string, unknown>[] {
  return notifications
    .filter((n) => n.method === "notifications/message")
    .map((n) => n.params);
}

test("initialize advertises logging only when a notification sink is wired", () => {
  const wired = harness();
  assert.deepEqual(initialize(wired.server).result?.capabilities?.logging, {});

  const unwired = harness({ sink: false });
  const caps = initialize(unwired.server).result?.capabilities;
  assert.equal(caps !== undefined && "logging" in caps, false);
});

test("logging/setLevel without a sink fails closed with LOGGING_UNAVAILABLE", () => {
  const { server } = harness({ sink: false });
  initialize(server);
  const resp = setLevel(server, "debug");
  assert.equal(resp.error?.code, LOGGING_UNAVAILABLE_CODE);
  assert.equal(resp.error?.data.code, "LOGGING_UNAVAILABLE");
  assert.equal(server.logLevel(), "info");
});

test("logging/setLevel before initialize is rejected and sets nothing", () => {
  const { server } = harness();
  const resp = setLevel(server, "debug");
  assert.equal(resp.error?.code, -32602);
  assert.equal(resp.error?.data.code, "INVALID_PARAMS");
  assert.equal(server.logLevel(), "info");
});

test("invalid levels are rejected fail-closed and the threshold stands", () => {
  const { server } = harness();
  initialize(server);
  assert.equal(setLevel(server, "warning").error, undefined);
  for (const bad of ["verbose", "WARN", "", 3, null, undefined]) {
    const resp = setLevel(server, bad);
    assert.equal(resp.error?.code, -32602, `level ${String(bad)}`);
    assert.equal(resp.error?.data.code, "INVALID_PARAMS");
    assert.equal(server.logLevel(), "warning");
  }
  const unknownKey = send(server, {
    jsonrpc: "2.0",
    id: 3,
    method: "logging/setLevel",
    params: { level: "debug", verbose: true },
  });
  assert.equal(unknownKey?.error?.data.code, "INVALID_PARAMS");
  assert.equal(server.logLevel(), "warning");
});

test("all eight RFC 5424 levels are accepted, in severity order", () => {
  const { server } = harness();
  initialize(server);
  assert.deepEqual(
    [...LOG_LEVELS],
    ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"],
  );
  for (const [index, level] of LOG_LEVELS.entries()) {
    assert.equal(isLogLevel(level), true);
    assert.equal(logSeverity(level), index);
    assert.equal(setLevel(server, level).error, undefined);
    assert.equal(server.logLevel(), level);
  }
  assert.equal(isLogLevel("trace"), false);
});

test("default threshold is info: debug is filtered and counted, info is sent", () => {
  const { server, notifications } = harness();
  initialize(server);
  assert.equal(server.logLevel(), "info");
  assert.equal(server.log("debug", "test", { n: 1 }), false);
  assert.equal(server.log("info", "test", { n: 2 }), true);
  assert.deepEqual(logRecords(notifications), [
    { level: "info", logger: "test", data: { n: 2 } },
  ]);
  const stats = server.notificationStats();
  assert.equal(stats.logLevel, "info");
  assert.equal(stats.logSent, 1);
  assert.equal(stats.logFiltered, 1);
});

test("threshold filtering: below is withheld, exactly at threshold is sent", () => {
  const { server, notifications } = harness();
  initialize(server);
  setLevel(server, "warning");
  for (const level of LOG_LEVELS) {
    const delivered = server.log(level, "test", level);
    assert.equal(delivered, logSeverity(level) >= logSeverity("warning"), level);
  }
  assert.deepEqual(
    logRecords(notifications).map((r) => r.level),
    ["warning", "error", "critical", "alert", "emergency"],
  );
  const stats = server.notificationStats();
  assert.equal(stats.logSent, 5);
  assert.equal(stats.logFiltered, 3);
  // Filtered records never reach the wire, so sent counts only deliveries.
  assert.equal(stats.sent, 5);
});

test("raising then lowering the threshold takes effect immediately", () => {
  const { server, notifications } = harness();
  initialize(server);
  setLevel(server, "error");
  assert.equal(server.log("warning", "test", "w1"), false);
  setLevel(server, "debug");
  assert.equal(server.log("debug", "test", "d1"), true);
  assert.equal(server.log("warning", "test", "w2"), true);
  assert.deepEqual(
    logRecords(notifications).map((r) => r.data),
    ["d1", "w2"],
  );
  assert.equal(server.notificationStats().logFiltered, 1);
});

test("a fresh initialize resets the threshold to the default", () => {
  const { server } = harness();
  initialize(server);
  setLevel(server, "emergency");
  assert.equal(server.logLevel(), "emergency");
  initialize(server);
  assert.equal(server.logLevel(), "info");
  assert.equal(server.log("debug", "test", "d"), false);
  assert.equal(server.log("info", "test", "i"), true);
});

test("tool context log defaults the logger to the tool name and honors the threshold", () => {
  const { server, notifications } = harness();
  initialize(server);
  server.registerTool(
    {
      name: "demo.noisy",
      description: "Logs at two levels.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    (_args, context) => {
      const debugSent = context.log("debug", { step: "start" });
      const infoSent = context.log("info", { step: "done" }, "demo.noisy.worker");
      return { debugSent, infoSent };
    },
  );
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "demo.noisy", apiKey: KEY, arguments: {} },
  });
  assert.deepEqual(resp?.result?.structuredContent, { debugSent: false, infoSent: true });
  assert.deepEqual(logRecords(notifications), [
    { level: "info", logger: "demo.noisy.worker", data: { step: "done" } },
  ]);
  assert.equal(server.notificationStats().logFiltered, 1);
});

test("a malformed context log surfaces as an INVALID_LOG tool error", () => {
  const { server } = harness();
  initialize(server);
  server.registerTool(
    {
      name: "demo.badlog",
      description: "Logs malformed data.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    (_args, context) => context.log("info", undefined),
  );
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "demo.badlog", apiKey: KEY, arguments: {} },
  });
  assert.equal(resp?.result?.isError, true);
  const structured = resp?.result?.structuredContent as { error: { code: string } };
  assert.equal(structured.error.code, "INVALID_LOG");
});

test("built-in execution failure logs error with tool and code, never arguments", () => {
  const { server, notifications } = harness();
  initialize(server);
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "task.get", apiKey: KEY, arguments: { id: "task-999" } },
  });
  assert.equal(resp?.result?.isError, true);
  const records = logRecords(notifications);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.level, "error");
  assert.equal(records[0]?.logger, "tools/call");
  const data = records[0]?.data as Record<string, unknown>;
  assert.equal(data.event, "tool_execution_failed");
  assert.equal(data.tool, "task.get");
  assert.equal(typeof data.code, "string");
  assert.equal(JSON.stringify(records).includes("task-999"), false);
  assert.equal(JSON.stringify(records).includes(KEY), false);
});

test("built-in invalid arguments log at warning; success logs nothing", () => {
  const { server, notifications } = harness();
  initialize(server);
  send(server, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "escrow.quote", apiKey: KEY, arguments: { amountCents: "lots" } },
  });
  send(server, {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "escrow.quote", apiKey: KEY, arguments: { amountCents: 1000 } },
  });
  const records = logRecords(notifications);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.level, "warning");
  assert.deepEqual(records[0]?.data, {
    event: "tool_execution_failed",
    tool: "escrow.quote",
    code: "INVALID_PARAMS",
  });
});

test("elicitation wait logs at info with missing field names only", async () => {
  const { server, notifications } = harness({
    clientRequest: async () => ({
      action: "accept",
      content: { title: "Write the launch post", amountCents: 12500 },
    }),
  });
  initialize(server, { elicitation: { form: {} } });
  const raw = await server.handleLineAsync(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "task.create", apiKey: KEY, arguments: {} },
    }),
  );
  assert.notEqual(raw, null);
  const records = logRecords(notifications);
  assert.deepEqual(records, [
    {
      level: "info",
      logger: "elicitation",
      data: { event: "elicitation_wait", tool: "task.create", missing: ["title", "amountCents"] },
    },
  ]);
  assert.equal(JSON.stringify(records).includes("Write the launch post"), false);
});

test("a throwing sink counts the log delivery failed and never propagates", () => {
  const server = new McpServer({
    apiKey: KEY,
    clientNotification: () => {
      throw new Error("sink down");
    },
  });
  initialize(server);
  assert.equal(server.log("error", "test", "boom"), false);
  const stats = server.notificationStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.logSent, 0);
});

test("validateLogMessage rejects malformed records, accepts JSON data", () => {
  assert.deepEqual(validateLogMessage("notice", "svc", { ok: true }), {
    level: "notice",
    logger: "svc",
    data: { ok: true },
  });
  assert.deepEqual(validateLogMessage("debug", "svc", "plain string").data, "plain string");
  assert.deepEqual(validateLogMessage("debug", "svc", null).data, null);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const bad of [
    () => validateLogMessage("verbose" as never, "svc", {}),
    () => validateLogMessage("info", "", {}),
    () => validateLogMessage("info", "x".repeat(129), {}),
    () => validateLogMessage("info", "svc", undefined),
    () => validateLogMessage("info", "svc", () => 1),
    () => validateLogMessage("info", "svc", circular),
    () => validateLogMessage("info", "svc", "y".repeat(LOG_DATA_MAX_CHARS)),
  ]) {
    assert.throws(bad, (err: unknown) => err instanceof LogValidationError && err.code === "INVALID_LOG");
  }
});

test("parseSetLevelParams accepts _meta and rejects everything malformed", () => {
  assert.deepEqual(parseSetLevelParams({ level: "alert" }), { level: "alert" });
  assert.deepEqual(parseSetLevelParams({ level: "alert", _meta: {} }), { level: "alert" });
  for (const bad of [undefined, null, "alert", {}, { level: "shout" }, { level: "alert", x: 1 }]) {
    assert.equal("error" in parseSetLevelParams(bad), true, JSON.stringify(bad));
  }
});
