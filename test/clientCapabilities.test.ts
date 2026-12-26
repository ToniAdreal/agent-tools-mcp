import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "../src/server.js";
import {
  ClientCapabilityError,
  parseClientCapabilities,
  parseRootsResult,
  resolveWithinRoots,
  validateElicitationResult,
  validateElicitationSchema,
} from "../src/client.js";

const KEY = "client-capabilities-test-key";

interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code: number; data: { code: string } };
}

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

function callTool(server: McpServer, name: string, args: unknown): RpcResponse {
  const raw = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name, apiKey: KEY, arguments: args },
    }),
  );
  return JSON.parse(raw as string) as RpcResponse;
}

function structured(resp: RpcResponse): Record<string, unknown> {
  return resp.result?.structuredContent as Record<string, unknown>;
}

test("capability parsing: bare elicitation is form, modes split, malformed reads as absent", () => {
  assert.deepEqual(parseClientCapabilities({ capabilities: {} }), {
    elicitationForm: false,
    elicitationUrl: false,
    roots: false,
    rootsListChanged: false,
    sampling: false,
  });
  assert.equal(parseClientCapabilities({ capabilities: { elicitation: {} } }).elicitationForm, true);
  const split = parseClientCapabilities({
    capabilities: { elicitation: { url: {} }, roots: { listChanged: true } },
  });
  assert.equal(split.elicitationForm, false);
  assert.equal(split.elicitationUrl, true);
  assert.equal(split.roots, true);
  assert.equal(split.rootsListChanged, true);
  assert.equal(parseClientCapabilities({ capabilities: { elicitation: "yes" } }).elicitationForm, false);
  assert.equal(parseClientCapabilities(undefined).roots, false);
  assert.equal(parseClientCapabilities({ capabilities: { roots: { listChanged: "yes" } } }).rootsListChanged, false);
});

test("elicit refuses before sending when the capability was not declared", async () => {
  let sent = 0;
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async () => {
      sent += 1;
      return { action: "accept", content: { title: "x" } };
    },
  });
  initialize(server, {});
  await assert.rejects(
    server.elicit("title?", {
      type: "object",
      properties: { title: { type: "string", minLength: 1 } },
      required: ["title"],
    }),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "ELICITATION_NOT_SUPPORTED",
  );
  assert.equal(sent, 0);
});

test("elicit refuses when no transport is wired, even with the capability declared", async () => {
  const server = new McpServer({ apiKey: KEY });
  initialize(server, { elicitation: { form: {} } });
  await assert.rejects(
    server.elicit("title?", { type: "object", properties: { title: { type: "string" } } }),
    (err: unknown) =>
      err instanceof ClientCapabilityError && err.code === "CLIENT_TRANSPORT_UNAVAILABLE",
  );
});

test("requested schema outside the subset is rejected before sending", async () => {
  let sent = 0;
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async () => {
      sent += 1;
      return { action: "accept", content: {} };
    },
  });
  initialize(server, { elicitation: {} });
  await assert.rejects(
    server.elicit("nested?", {
      type: "object",
      properties: { addr: { type: "object" } },
    } as never),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "ELICITATION_INVALID_SCHEMA",
  );
  assert.throws(
    () => validateElicitationSchema({ type: "object", properties: { a: { type: "string", format: "email" } } }),
    /unsupported keyword format/,
  );
  assert.throws(
    () =>
      validateElicitationSchema({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["missing"],
      }),
    /required must list declared properties/,
  );
  assert.equal(sent, 0);
});

test("accepted elicitation content is re-validated against the sent schema", async () => {
  const schema = validateElicitationSchema({
    type: "object",
    properties: {
      title: { type: "string", minLength: 2, maxLength: 10 },
      amountCents: { type: "integer", minimum: 0 },
      priority: { type: "string", enum: ["low", "high"] },
    },
    required: ["title", "amountCents"],
  });
  assert.deepEqual(
    validateElicitationResult(
      { action: "accept", content: { title: "Ship it", amountCents: 500, priority: "high" } },
      schema,
    ),
    { action: "accept", content: { title: "Ship it", amountCents: 500, priority: "high" } },
  );
  for (const bad of [
    { action: "accept", content: { title: "x", amountCents: 1 } }, // minLength
    { action: "accept", content: { title: "ok", amountCents: -1 } }, // minimum
    { action: "accept", content: { title: "ok", amountCents: 1.5 } }, // integer
    { action: "accept", content: { title: "ok", amountCents: 1, priority: "mid" } }, // enum
    { action: "accept", content: { title: "ok" } }, // missing required
    { action: "accept", content: { title: "ok", amountCents: 1, extra: true } }, // undeclared
    { action: "accept" }, // no content
    { action: "decline", content: { title: "ok" } }, // smuggled content
    { action: "maybe", content: {} }, // unknown action
  ]) {
    assert.throws(
      () => validateElicitationResult(bad, schema),
      (err: unknown) =>
        err instanceof ClientCapabilityError && err.code === "ELICITATION_INVALID_RESPONSE",
      JSON.stringify(bad),
    );
  }
});

test("handleLineAsync elicits missing task.create fields and creates the task on accept", async () => {
  const seen: Array<{ method: string; params: unknown }> = [];
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async (method, params) => {
      seen.push({ method, params });
      return { action: "accept", content: { title: "Elicited title", amountCents: 4200 } };
    },
  });
  initialize(server, { elicitation: { form: {} } });
  const raw = await server.handleLineAsync(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "task.create", apiKey: KEY, arguments: { currency: "EUR" } },
    }),
  );
  const resp = JSON.parse(raw as string) as RpcResponse;
  assert.equal(resp.error, undefined);
  assert.equal(structured(resp).title, "Elicited title");
  assert.equal(structured(resp).amountCents, 4200);
  assert.equal(structured(resp).currency, "EUR");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.method, "elicitation/create");
  const params = seen[0]?.params as { requestedSchema: { required: string[] } };
  assert.deepEqual(params.requestedSchema.required, ["title", "amountCents"]);
  // Audit: schema hash + action recorded, user input nowhere.
  const ndjson = server.exportAuditNdjson();
  assert.ok(!ndjson.includes("Elicited title"), "audit must not contain elicited plaintext");
  const elicitation = server.auditEntries().find((e) => e.action === "ELICITATION");
  assert.equal(elicitation?.tool, "elicitation:create:accept");
  assert.match(elicitation?.argsHash ?? "", /^sha256:[0-9a-f]{64}$/);
});

test("decline and cancel never execute the tool", async () => {
  for (const action of ["decline", "cancel"] as const) {
    const server = new McpServer({
      apiKey: KEY,
      clientRequest: async () => ({ action }),
    });
    initialize(server, { elicitation: {} });
    const raw = await server.handleLineAsync(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "task.create", apiKey: KEY, arguments: { amountCents: 100 } },
      }),
    );
    const resp = JSON.parse(raw as string) as RpcResponse;
    assert.equal(resp.result?.isError, true);
    const error = structured(resp).error as { code: string };
    assert.equal(error.code, action === "decline" ? "ELICITATION_DECLINED" : "ELICITATION_CANCELLED");
    assert.equal(server.engine.listTasks().length, 0, "tool must not have run");
    const labels = server.auditEntries().map((e) => `${e.action}:${e.tool}`);
    assert.ok(labels.includes(`ELICITATION:elicitation:create:${action}`));
  }
});

test("an unauthenticated call never prompts the user", async () => {
  let sent = 0;
  const server = new McpServer({
    apiKey: KEY,
    clientRequest: async () => {
      sent += 1;
      return { action: "accept", content: { title: "x", amountCents: 1 } };
    },
  });
  initialize(server, { elicitation: {} });
  const raw = await server.handleLineAsync(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "task.create", apiKey: "wrong-key", arguments: {} },
    }),
  );
  const resp = JSON.parse(raw as string) as RpcResponse;
  assert.equal(resp.error?.data.code, "UNAUTHORIZED");
  assert.equal(sent, 0);
});

test("elicitation timeout is named and audited", async () => {
  const server = new McpServer({
    apiKey: KEY,
    clientRequestTimeoutMs: 20,
    clientRequest: () => new Promise(() => {}),
  });
  initialize(server, { elicitation: {} });
  await assert.rejects(
    server.elicit("title?", { type: "object", properties: { title: { type: "string" } } }),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "ELICITATION_TIMEOUT",
  );
  const entry = server.auditEntries().find((e) => e.action === "ELICITATION");
  assert.equal(entry?.errorCode, "ELICITATION_TIMEOUT");
  assert.equal(entry?.outcome, "TOOL_EXECUTION_FAILED");
});

test("roots/list parses file URIs, caches, and list_changed invalidates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-roots-"));
  try {
    let calls = 0;
    const server = new McpServer({
      apiKey: KEY,
      clientRequest: async (method) => {
        calls += 1;
        assert.equal(method, "roots/list");
        return { roots: [{ uri: pathToFileURL(dir).href, name: "ws" }] };
      },
    });
    initialize(server, { roots: { listChanged: true } });
    const first = await server.listRoots();
    assert.equal(first[0]?.path, dir);
    assert.equal(first[0]?.name, "ws");
    await server.listRoots();
    assert.equal(calls, 1, "second listRoots must hit the cache");
    server.handleLine(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }),
    );
    assert.equal(server.cachedRoots(), null);
    await server.listRoots();
    assert.equal(calls, 2, "list_changed must force a refetch");
    const audit = server.auditEntries().filter((e) => e.action === "ROOTS_LIST");
    assert.equal(audit.length, 2);
    assert.ok(!server.exportAuditNdjson().includes(dir), "audit must not contain root paths");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("roots/list refuses undeclared capability and non-file roots", async () => {
  const undeclared = new McpServer({ apiKey: KEY, clientRequest: async () => ({ roots: [] }) });
  initialize(undeclared, {});
  await assert.rejects(
    undeclared.listRoots(),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "ROOTS_NOT_SUPPORTED",
  );
  assert.throws(
    () => parseRootsResult({ roots: [{ uri: "https://example.com/ws" }] }),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "ROOTS_INVALID_RESPONSE",
  );
  assert.throws(() => parseRootsResult({ roots: [{ uri: "file://remotehost/ws" }] }), /local file/);
  assert.throws(() => parseRootsResult({}), /roots array/);
});

test("resolveWithinRoots allows inside paths and rejects traversal", () => {
  const roots = parseRootsResult({ roots: [{ uri: "file:///srv/workspace" }] });
  assert.equal(resolveWithinRoots("notes/todo.md", roots), "/srv/workspace/notes/todo.md");
  assert.equal(resolveWithinRoots("/srv/workspace", roots), "/srv/workspace");
  assert.throws(
    () => resolveWithinRoots("../secret.txt", roots),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "PATH_OUTSIDE_ROOTS",
  );
  assert.throws(() => resolveWithinRoots("/srv/workspace-other/x", roots), /outside every/);
  assert.throws(
    () => resolveWithinRoots("anything", []),
    (err: unknown) => err instanceof ClientCapabilityError && err.code === "ROOTS_NOT_AVAILABLE",
  );
});

test("workspace.readText reads inside roots and refuses traversal, symlinks, and no-roots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "mcp-outside-"));
  try {
    writeFileSync(join(dir, "hello.txt"), "hello roots\n");
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    symlinkSync(join(outside, "secret.txt"), join(dir, "link.txt"));

    const noRoots = new McpServer({ apiKey: KEY, clientRequest: async () => ({ roots: [] }) });
    initialize(noRoots, { roots: {} });
    const refused = callTool(noRoots, "workspace.readText", { path: join(dir, "hello.txt") });
    assert.equal((structured(refused).error as { code: string }).code, "ROOTS_NOT_AVAILABLE");

    const server = new McpServer({
      apiKey: KEY,
      clientRequest: async () => ({ roots: [{ uri: pathToFileURL(dir).href }] }),
    });
    initialize(server, { roots: {} });
    await server.listRoots();

    const ok = callTool(server, "workspace.readText", { path: "hello.txt" });
    assert.equal(ok.result?.isError, false);
    assert.equal(structured(ok).text, "hello roots\n");

    const traversal = callTool(server, "workspace.readText", {
      path: join(dir, "..", "etc", "passwd"),
    });
    assert.equal((structured(traversal).error as { code: string }).code, "PATH_OUTSIDE_ROOTS");

    const symlink = callTool(server, "workspace.readText", { path: "link.txt" });
    assert.equal((structured(symlink).error as { code: string }).code, "PATH_OUTSIDE_ROOTS");

    const missing = callTool(server, "workspace.readText", { path: "nope.txt" });
    assert.equal((structured(missing).error as { code: string }).code, "WORKSPACE_FILE_NOT_FOUND");

    const capped = callTool(server, "workspace.readText", { path: "hello.txt", maxBytes: 4 });
    assert.equal((structured(capped).error as { code: string }).code, "WORKSPACE_FILE_TOO_LARGE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
