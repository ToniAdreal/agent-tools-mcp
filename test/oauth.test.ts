import { test } from "node:test";
import assert from "node:assert/strict";
import { INSUFFICIENT_SCOPE_CODE, McpServer } from "../src/server.js";
import {
  OAuthConfigError,
  OAuthResourceServer,
  type OAuthTokenClaims,
} from "../src/oauth.js";

const RESOURCE = "https://mcp.example.com/mcp";
const ISSUER = "https://auth.example.com";
const SCOPES = ["task:read", "task:write", "escrow:quote", "workspace:read"];
const NOW = 1_800_000_000_000;

function claims(overrides: Partial<OAuthTokenClaims> = {}): OAuthTokenClaims {
  return {
    principal: "agent-42",
    audience: RESOURCE,
    expiresAtMs: NOW + 60_000,
    scopes: ["task:read"],
    issuer: ISSUER,
    ...overrides,
  };
}

const TOKENS: Record<string, OAuthTokenClaims> = {
  "read-token": claims(),
  "write-token": claims({ scopes: "task:read task:write" }),
  "expired-token": claims({ expiresAtMs: NOW }),
  "wrong-aud-token": claims({ audience: "https://other.example.com/mcp" }),
  "wrong-iss-token": claims({ issuer: "https://evil.example.com" }),
  "future-token": claims({ notBeforeMs: NOW + 1_000 }),
};

function oauthServer(extra: Record<string, unknown> = {}): McpServer {
  return new McpServer({
    apiKey: "dev-key",
    now: () => NOW,
    oauth: {
      resource: RESOURCE,
      authorizationServers: [ISSUER],
      scopesSupported: SCOPES,
      validateToken: (token) => TOKENS[token] ?? null,
    },
    ...extra,
  });
}

interface Rpc {
  result?: Record<string, unknown> & {
    tools?: { name: string; requiredScopes?: string[] }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: {
    code: number;
    message: string;
    data: {
      code: string;
      httpStatus?: number;
      wwwAuthenticate?: string;
      requiredScopes?: string[];
      missingScopes?: string[];
    };
  };
}

function send(server: McpServer, message: unknown, authorization?: string): Rpc {
  const line = server.handleLine(
    JSON.stringify(message),
    authorization === undefined ? undefined : { authorization },
  );
  assert.notEqual(line, null);
  return JSON.parse(line as string) as Rpc;
}

function callTool(server: McpServer, name: string, args: unknown, authorization?: string): Rpc {
  return send(
    server,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    authorization,
  );
}

test("protected-resource metadata names resource, servers, and scopes", () => {
  const server = oauthServer();
  assert.deepEqual(server.protectedResourceMetadata(), {
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
  });
  // No OAuth configured: no metadata, no header verdict.
  const plain = new McpServer({ apiKey: "dev-key" });
  assert.equal(plain.protectedResourceMetadata(), null);
  assert.equal(plain.authorizeHttpRequest(undefined), null);
});

test("no token yields a 401 challenge pointing at the metadata document", () => {
  const server = oauthServer();
  const decision = server.authorizeHttpRequest(undefined, ["task:write"]);
  assert.equal(decision?.authorized, false);
  if (decision === null || decision.authorized) assert.fail("expected a denial");
  assert.equal(decision.status, 401);
  assert.equal(decision.code, "MISSING_TOKEN");
  assert.match(
    decision.wwwAuthenticate,
    /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
  assert.match(decision.wwwAuthenticate, /scope="task:write"/);
  assert.equal(decision.headers["WWW-Authenticate"], decision.wwwAuthenticate);
});

test("expired, wrong-audience, wrong-issuer, and not-yet-valid tokens are named apart", () => {
  const server = oauthServer();
  const cases: [string, string][] = [
    ["expired-token", "TOKEN_EXPIRED"], // exp exactly now is expired
    ["wrong-aud-token", "AUDIENCE_MISMATCH"],
    ["wrong-iss-token", "ISSUER_MISMATCH"],
    ["future-token", "TOKEN_NOT_YET_VALID"],
    ["forged-token", "INVALID_TOKEN"],
  ];
  for (const [token, code] of cases) {
    const decision = server.authorizeHttpRequest(`Bearer ${token}`);
    assert.equal(decision?.authorized, false, token);
    if (decision === null || decision.authorized) assert.fail("expected a denial");
    assert.equal(decision.code, code, token);
    assert.equal(decision.status, 401, token);
    assert.match(decision.wwwAuthenticate, /error="invalid_token"/, token);
    assert.ok(!decision.wwwAuthenticate.includes(token), "challenge must not echo the token");
  }
  // Malformed headers never reach the validator as a token.
  for (const header of ["Basic abc", "Bearer", "Bearer two tokens", "Bearer "]) {
    const decision = server.authorizeHttpRequest(header);
    assert.equal(decision?.authorized, false, header);
    if (decision !== null && !decision.authorized) assert.equal(decision.code, "INVALID_TOKEN");
  }
});

test("a token with the required scope calls the tool; audit records principal, not token", () => {
  const server = oauthServer();
  const created = callTool(
    server,
    "task.create",
    { title: "Ship it", amountCents: 500 },
    "Bearer write-token",
  );
  assert.equal(created.error, undefined);
  assert.equal(created.result?.structuredContent?.state, "DRAFT");
  const [record] = server.auditEntries();
  assert.equal(record?.authMethod, "oauth-bearer");
  assert.equal(record?.principal, "agent-42");
  assert.deepEqual(record?.scopes, ["task:read", "task:write"]);
  assert.equal(record?.scopeDecision, "granted");
  assert.ok(!server.exportAuditNdjson().includes("write-token"));
});

test("insufficient scope is a named 403 and the tool never runs", () => {
  const server = oauthServer();
  const denied = callTool(
    server,
    "task.create",
    { title: "Nope", amountCents: 500 },
    "Bearer read-token",
  );
  assert.equal(denied.error?.code, INSUFFICIENT_SCOPE_CODE);
  assert.equal(denied.error?.data.code, "INSUFFICIENT_SCOPE");
  assert.equal(denied.error?.data.httpStatus, 403);
  assert.deepEqual(denied.error?.data.requiredScopes, ["task:write"]);
  assert.deepEqual(denied.error?.data.missingScopes, ["task:write"]);
  assert.match(denied.error?.data.wwwAuthenticate ?? "", /error="insufficient_scope"/);
  assert.match(denied.error?.data.wwwAuthenticate ?? "", /scope="task:write"/);
  // Nothing executed: no task exists, and the audit verdict says so.
  assert.equal(server.engine.listTasks().length, 0);
  const [record] = server.auditEntries();
  assert.equal(record?.outcome, "AUTH_FAILED");
  assert.equal(record?.errorCode, "INSUFFICIENT_SCOPE");
  assert.equal(record?.scopeDecision, "insufficient");
  assert.equal(record?.principal, "agent-42");
  assert.ok(!server.exportAuditNdjson().includes("read-token"));
});

test("a presented bearer token never falls back to a valid API key", () => {
  const server = oauthServer();
  const resp = send(
    server,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "task.get", apiKey: "dev-key", arguments: { id: "task-1" } },
    },
    "Bearer expired-token",
  );
  assert.equal(resp.error?.data.code, "TOKEN_EXPIRED");
});

test("the API-key path is unchanged when no bearer token is presented", () => {
  const server = oauthServer();
  const resp = send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "escrow.quote", apiKey: "dev-key", arguments: { amountCents: 10000 } },
  });
  assert.equal(resp.error, undefined);
  const [record] = server.auditEntries();
  assert.equal(record?.authMethod, "api-key");
  assert.equal(record?.principal, undefined);
});

test("tools/list filters to the token's scopes and advertises requiredScopes", () => {
  const server = oauthServer();
  const open = send(server, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(open.result?.tools?.length, 6);
  assert.deepEqual(
    open.result?.tools?.find((t) => t.name === "task.create")?.requiredScopes,
    ["task:write"],
  );
  const filtered = send(server, { jsonrpc: "2.0", id: 2, method: "tools/list" }, "Bearer read-token");
  assert.deepEqual(
    filtered.result?.tools?.map((t) => t.name),
    ["task.get", "settlement.status"],
  );
  const forged = send(server, { jsonrpc: "2.0", id: 3, method: "tools/list" }, "Bearer forged-token");
  assert.equal(forged.error?.data.code, "INVALID_TOKEN");
  assert.equal(forged.error?.data.httpStatus, 401);
});

test("bearer auth guards resources too, with the principal in audit", () => {
  const server = oauthServer();
  callTool(server, "task.create", { title: "Ship it", amountCents: 500 }, "Bearer write-token");
  const read = send(
    server,
    { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "task://task-1" } },
    "Bearer read-token",
  );
  assert.equal(read.error, undefined);
  const record = server.auditEntries().at(-1);
  assert.equal(record?.action, "RESOURCE_READ");
  assert.equal(record?.principal, "agent-42");
});

test("embedder tools declare scopes; undeclared scopes fail closed at registration", () => {
  const server = oauthServer();
  let ran = 0;
  server.registerTool(
    {
      name: "admin.purge",
      description: "Purge everything",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      requiredScopes: ["task:write"],
    },
    () => {
      ran += 1;
      return { purged: true };
    },
  );
  const denied = callTool(server, "admin.purge", {}, "Bearer read-token");
  assert.equal(denied.error?.data.code, "INSUFFICIENT_SCOPE");
  assert.equal(ran, 0);
  const allowed = callTool(server, "admin.purge", {}, "Bearer write-token");
  assert.equal(allowed.error, undefined);
  assert.equal(ran, 1);
  assert.throws(
    () =>
      server.registerTool(
        {
          name: "admin.nuke",
          description: "Nuke",
          inputSchema: { type: "object", properties: {} },
          requiredScopes: ["admin:nuke"],
        },
        () => ({}),
      ),
    OAuthConfigError,
  );
  assert.throws(
    () =>
      server.registerTool(
        {
          name: "admin.bad",
          description: "Bad scope shape",
          inputSchema: { type: "object", properties: {} },
          requiredScopes: ["has space"],
        },
        () => ({}),
      ),
    OAuthConfigError,
  );
});

test("malformed OAuth configuration fails closed at construction", () => {
  const base = {
    resource: RESOURCE,
    authorizationServers: [ISSUER],
    scopesSupported: SCOPES,
    validateToken: () => null,
  };
  // A built-in tool scope missing from scopesSupported.
  assert.throws(
    () => new McpServer({ oauth: { ...base, scopesSupported: ["task:read"] } }),
    OAuthConfigError,
  );
  assert.throws(
    () => new McpServer({ oauth: { ...base, resource: "http://mcp.example.com/mcp" } }),
    OAuthConfigError,
  );
  assert.throws(
    () => new McpServer({ oauth: { ...base, authorizationServers: [] } }),
    OAuthConfigError,
  );
  assert.throws(
    () => new McpServer({ oauth: { ...base, scopesSupported: ["task:read", "task:read"] } }),
    OAuthConfigError,
  );
  // Localhost http is the dev exception, and the metadata URL derives.
  const local = new OAuthResourceServer({
    ...base,
    resource: "http://localhost:8787/mcp",
  });
  assert.equal(
    local.protectedResourceMetadata().resource,
    "http://localhost:8787/mcp",
  );
  const decision = local.authorize(undefined);
  assert.equal(decision.authorized, false);
  if (!decision.authorized) {
    assert.match(decision.wwwAuthenticate, /localhost:8787\/\.well-known\/oauth-protected-resource\/mcp/);
  }
});

test("a bearer token on a server without OAuth is refused, not ignored", () => {
  const server = new McpServer({ apiKey: "dev-key" });
  const resp = callTool(server, "task.get", { id: "task-1" }, "Bearer read-token");
  assert.equal(resp.error?.data.code, "OAUTH_NOT_CONFIGURED");
  assert.equal(server.engine.listTasks().length, 0);
});

test("validator exceptions and malformed claims are invalid tokens, never crashes", () => {
  const throwing = new OAuthResourceServer({
    resource: RESOURCE,
    authorizationServers: [ISSUER],
    scopesSupported: SCOPES,
    now: () => NOW,
    validateToken: () => {
      throw new Error("idp down");
    },
  });
  const decision = throwing.authorize("Bearer anything");
  assert.equal(decision.authorized, false);
  if (!decision.authorized) assert.equal(decision.code, "INVALID_TOKEN");
  const malformed = new OAuthResourceServer({
    resource: RESOURCE,
    authorizationServers: [ISSUER],
    scopesSupported: SCOPES,
    now: () => NOW,
    validateToken: () => ({ audience: RESOURCE, expiresAtMs: NOW + 1000, scopes: [] }),
  });
  const noPrincipal = malformed.authorize("Bearer anything");
  assert.equal(noPrincipal.authorized, false);
  if (!noPrincipal.authorized) assert.equal(noPrincipal.code, "INVALID_TOKEN");
});
