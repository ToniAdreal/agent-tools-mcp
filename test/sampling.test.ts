import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import {
  ClientCapabilityError,
  parseClientCapabilities,
  validateSamplingRequest,
  validateSamplingResult,
} from "../src/client.js";

const KEY = "sampling-test-key";

function initialize(server: McpServer, capabilities: unknown): void {
  const raw = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities, clientInfo: { name: "t", version: "0" } },
    }),
  );
  assert.notEqual(raw, null);
}

const REQUEST = {
  messages: [{ role: "user" as const, content: { type: "text" as const, text: "Summarize the escrow state." } }],
  maxTokens: 256,
  systemPrompt: "Be terse.",
  includeContext: "thisServer" as const,
  temperature: 0.2,
  stopSequences: ["END"],
  modelPreferences: { hints: [{ name: "claude" }], intelligencePriority: 0.8, costPriority: 0.2 },
};

test("sampling capability parses only from an object declaration", () => {
  assert.equal(parseClientCapabilities({ capabilities: { sampling: {} } }).sampling, true);
  assert.equal(parseClientCapabilities({ capabilities: { sampling: "yes" } }).sampling, false);
  assert.equal(parseClientCapabilities({ capabilities: {} }).sampling, false);
});

test("sample refuses before sending when the capability was not declared", async () => {
  let sent = 0;
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async () => {
      sent += 1;
      return { role: "assistant", model: "m", content: { type: "text", text: "hi" } };
    },
  });
  initialize(server, {});
  await assert.rejects(server.sample(REQUEST), (err: unknown) => {
    assert.ok(err instanceof ClientCapabilityError);
    assert.equal(err.code, "SAMPLING_NOT_SUPPORTED");
    return true;
  });
  assert.equal(sent, 0);
  const audit = server.auditEntries().find((e) => e.action === "SAMPLING");
  assert.equal(audit?.tool, "sampling:createMessage:error");
  assert.equal(audit?.errorCode, "SAMPLING_NOT_SUPPORTED");
});

test("sample round-trips, normalizes array content, and audits hash + model only", async () => {
  const seen: { method: string; params: unknown }[] = [];
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async (method, params) => {
      seen.push({ method, params });
      return {
        role: "assistant",
        model: "demo-model-1",
        stopReason: "endTurn",
        content: [
          { type: "text", text: "Escrow is " },
          { type: "text", text: "funded." },
        ],
      };
    },
  });
  initialize(server, { sampling: {} });
  const result = await server.sample(REQUEST);
  assert.equal(seen[0]?.method, "sampling/createMessage");
  assert.deepEqual(seen[0]?.params, REQUEST);
  assert.equal(result.text, "Escrow is funded.");
  assert.equal(result.model, "demo-model-1");
  assert.equal(result.stopReason, "endTurn");
  const ndjson = server.exportAuditNdjson();
  assert.ok(!ndjson.includes("Summarize the escrow"), "audit must not contain prompt plaintext");
  assert.ok(!ndjson.includes("funded"), "audit must not contain completion plaintext");
  const audit = server.auditEntries().find((e) => e.action === "SAMPLING");
  assert.equal(audit?.tool, "sampling:createMessage:demo-model-1");
  assert.match(audit?.argsHash ?? "", /^sha256:[0-9a-f]{64}$/);
});

test("requests outside the supported subset are rejected before sending", () => {
  const bad: unknown[] = [
    { messages: [], maxTokens: 10 },
    { messages: REQUEST.messages, maxTokens: 0 },
    { messages: REQUEST.messages, maxTokens: 100001 },
    { messages: REQUEST.messages, maxTokens: 1.5 },
    { messages: [{ role: "system", content: { type: "text", text: "x" } }], maxTokens: 10 },
    { messages: [{ role: "user", content: { type: "image", data: "…", mimeType: "image/png" } }], maxTokens: 10 },
    { messages: [{ role: "user", content: { type: "text", text: "" } }], maxTokens: 10 },
    { ...REQUEST, temperature: 3 },
    { ...REQUEST, includeContext: "everything" },
    { ...REQUEST, modelPreferences: { costPriority: 1.5 } },
    { ...REQUEST, tools: [] },
  ];
  for (const raw of bad) {
    assert.throws(
      () => validateSamplingRequest(raw),
      (err: unknown) => err instanceof ClientCapabilityError && err.code === "SAMPLING_INVALID_REQUEST",
    );
  }
  // Boundary values pass: maxTokens ceiling and priority extremes.
  assert.equal(validateSamplingRequest({ messages: REQUEST.messages, maxTokens: 100000 }).maxTokens, 100000);
  assert.equal(
    validateSamplingRequest({ ...REQUEST, modelPreferences: { costPriority: 0, speedPriority: 1 } })
      .modelPreferences?.speedPriority,
    1,
  );
});

test("malformed sampling results are rejected, never passed through", async () => {
  const bad: unknown[] = [
    { role: "user", model: "m", content: { type: "text", text: "x" } },
    { role: "assistant", content: { type: "text", text: "x" } },
    { role: "assistant", model: "m", content: { type: "image", data: "…", mimeType: "image/png" } },
    { role: "assistant", model: "m", content: [] },
    { role: "assistant", model: "m", content: { type: "text", text: "" } },
    "done",
  ];
  for (const raw of bad) {
    assert.throws(
      () => validateSamplingResult(raw),
      (err: unknown) => err instanceof ClientCapabilityError && err.code === "SAMPLING_INVALID_RESPONSE",
    );
  }
  // And through the server path, the failure is audited as an error.
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async () => ({ role: "assistant", model: "m", content: { type: "audio", data: "…" } }),
  });
  initialize(server, { sampling: {} });
  await assert.rejects(
    server.sample(REQUEST),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "SAMPLING_INVALID_RESPONSE",
  );
  const audit = server.auditEntries().find((e) => e.action === "SAMPLING");
  assert.equal(audit?.errorCode, "SAMPLING_INVALID_RESPONSE");
});

test("sampling timeout is named and audited", async () => {
  const server = new McpServer({
    apiKey: KEY,
    clientRequestTimeoutMs: 20,
    clientRequest: () => new Promise(() => {}),
  });
  initialize(server, { sampling: {} });
  await assert.rejects(
    server.sample(REQUEST),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "SAMPLING_TIMEOUT",
  );
  assert.equal(server.auditEntries().find((e) => e.action === "SAMPLING")?.errorCode, "SAMPLING_TIMEOUT");
});
