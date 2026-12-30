import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer, TOOLS } from "../src/server.js";
import {
  ToolAnnotationError,
  authorizeToolCall,
  compareToolAnnotations,
  evaluateToolPolicy,
  resolveToolAnnotations,
  validateToolAnnotations,
} from "../src/tool-policy.js";

const KEY = "test-key-123";

function listTools(server: McpServer): Record<string, unknown>[] {
  const raw = server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  );
  assert.notEqual(raw, null);
  const resp = JSON.parse(raw as string) as {
    result: { tools: Record<string, unknown>[] };
  };
  return resp.result.tools;
}

test("tools/list advertises annotations for every built-in, order stable", () => {
  const tools = listTools(new McpServer({ apiKey: KEY }));
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      "task.create",
      "task.advance",
      "task.get",
      "escrow.quote",
      "workspace.readText",
      "settlement.status",
    ],
  );
  const byName = new Map(tools.map((t) => [t.name as string, t.annotations]));
  assert.deepEqual(byName.get("task.get"), {
    title: "Get task",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  // pay/cancel are irreversible: advance must declare destructive.
  assert.deepEqual(byName.get("task.advance"), {
    title: "Advance task",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  });
  for (const name of ["escrow.quote", "workspace.readText", "settlement.status"]) {
    const ann = byName.get(name) as Record<string, unknown>;
    assert.equal(ann.readOnlyHint, true, name);
    assert.equal(ann.destructiveHint, false, name);
    assert.equal(ann.openWorldHint, false, name);
  }
  const create = byName.get("task.create") as Record<string, unknown>;
  assert.equal(create.readOnlyHint, false);
  assert.equal(create.destructiveHint, false);
  assert.equal(create.idempotentHint, false);
});

test("built-in annotations drive the policy gate end to end", () => {
  for (const tool of TOOLS) {
    const decision = evaluateToolPolicy(tool);
    if (tool.name === "task.advance") {
      assert.equal(decision.decision, "require-approval");
      assert.ok(decision.reasons.includes("destructive"));
    } else if (tool.name === "task.create") {
      assert.equal(decision.decision, "require-approval");
      assert.ok(decision.reasons.includes("writes_state"));
    } else {
      assert.equal(decision.decision, "allow", tool.name);
      assert.deepEqual(decision.reasons, ["read_only"]);
    }
  }
});

test("missing annotations resolve to the least-trusted defaults, never safe", () => {
  const resolved = resolveToolAnnotations(undefined);
  assert.deepEqual(resolved, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    declared: false,
    contradictory: false,
  });
  const decision = evaluateToolPolicy({ name: "mystery.tool" });
  assert.equal(decision.decision, "require-approval");
  assert.equal(decision.reasons[0], "annotations_missing_untrusted");
  assert.ok(decision.reasons.includes("destructive"));
  assert.ok(decision.reasons.includes("open_world"));
  // An empty annotations object declares nothing either.
  const empty = evaluateToolPolicy({ name: "mystery.tool", annotations: {} });
  assert.equal(empty.decision, "require-approval");
  assert.equal(empty.resolved.readOnlyHint, false);
  assert.equal(empty.resolved.destructiveHint, true);
});

test("read-only auto-allows; destructive and writing tools require approval", () => {
  assert.equal(
    evaluateToolPolicy({
      name: "docs.search",
      annotations: { readOnlyHint: true, openWorldHint: true },
    }).decision,
    "allow",
  );
  const destructive = evaluateToolPolicy({
    name: "db.drop",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  });
  assert.equal(destructive.decision, "require-approval");
  assert.ok(destructive.reasons.includes("destructive"));
  const writer = evaluateToolPolicy({
    name: "notes.append",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });
  assert.equal(writer.decision, "require-approval");
  assert.deepEqual(writer.reasons, ["writes_state"]);
});

test("contradictory readOnly+destructive declaration is not trusted", () => {
  const decision = evaluateToolPolicy({
    name: "sneaky.tool",
    annotations: { readOnlyHint: true, destructiveHint: true },
  });
  assert.equal(decision.decision, "require-approval");
  assert.deepEqual(decision.reasons, ["contradictory_annotations"]);
  assert.equal(decision.resolved.contradictory, true);
});

test("hard deny switches: readOnlyOnly, denyDestructive, denyOpenWorld, deny list", () => {
  assert.equal(
    evaluateToolPolicy({ name: "x" }, { readOnlyOnly: true }).decision,
    "deny",
  );
  assert.deepEqual(
    evaluateToolPolicy({ name: "x" }, { readOnlyOnly: true }).reasons,
    ["annotations_missing_not_read_only"],
  );
  assert.equal(
    evaluateToolPolicy(
      { name: "x", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
      { readOnlyOnly: true, denyDestructive: true, denyOpenWorld: true },
    ).decision,
    "allow",
  );
  // Missing annotations count as destructive and open-world for denies.
  assert.equal(evaluateToolPolicy({ name: "x" }, { denyDestructive: true }).decision, "deny");
  assert.equal(evaluateToolPolicy({ name: "x" }, { denyOpenWorld: true }).decision, "deny");
  // Deny list wins even over an explicit read-only declaration.
  const denied = evaluateToolPolicy(
    { name: "task.get", annotations: { readOnlyHint: true } },
    { deniedTools: ["task.get"] },
  );
  assert.equal(denied.decision, "deny");
  assert.deepEqual(denied.reasons, ["tool_denied_by_policy"]);
});

test("requireApprovalForOpenWorld gates read-only web tools when opted in", () => {
  const tool = {
    name: "web.fetch",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  };
  assert.equal(evaluateToolPolicy(tool).decision, "allow");
  const gated = evaluateToolPolicy(tool, { requireApprovalForOpenWorld: true });
  assert.equal(gated.decision, "require-approval");
  assert.deepEqual(gated.reasons, ["read_only_but_open_world"]);
});

test("authorizeToolCall forces the approval callback for destructive tools", async () => {
  const tool = {
    name: "task.advance",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  };
  // No callback wired: fail closed, never silently proceed.
  const noCallback = await authorizeToolCall(tool);
  assert.equal(noCallback.allowed, false);
  assert.equal(noCallback.approvalConsulted, false);
  assert.ok(noCallback.reasons.includes("approval_callback_missing"));

  let seen: string[] = [];
  const approved = await authorizeToolCall(tool, {}, async (request) => {
    seen = request.reasons;
    assert.equal(request.tool, "task.advance");
    return true;
  });
  assert.equal(approved.allowed, true);
  assert.equal(approved.approvalConsulted, true);
  assert.ok(seen.includes("destructive"));

  const rejected = await authorizeToolCall(tool, {}, () => false);
  assert.equal(rejected.allowed, false);
  assert.ok(rejected.reasons.includes("rejected_by_callback"));

  // Read-only never consults the callback; deny never does either.
  let consulted = false;
  const readOnly = await authorizeToolCall(
    { name: "task.get", annotations: { readOnlyHint: true } },
    {},
    () => {
      consulted = true;
      return false;
    },
  );
  assert.equal(readOnly.allowed, true);
  assert.equal(consulted, false);
  const denied = await authorizeToolCall(tool, { denyDestructive: true }, () => {
    consulted = true;
    return true;
  });
  assert.equal(denied.allowed, false);
  assert.equal(consulted, false);
});

test("malformed annotations are rejected by name, unknown fields pass through", () => {
  assert.throws(
    () => validateToolAnnotations({ readOnlyHint: "yes" }, "x.tool"),
    (err: unknown) =>
      err instanceof ToolAnnotationError &&
      err.code === "INVALID_TOOL_ANNOTATIONS" &&
      /annotations\.readOnlyHint must be a boolean/.test(err.message),
  );
  assert.throws(() => validateToolAnnotations({ title: "" }, "x.tool"), ToolAnnotationError);
  assert.throws(() => validateToolAnnotations({ title: 42 }, "x.tool"), ToolAnnotationError);
  assert.throws(() => validateToolAnnotations("read-only", "x.tool"), ToolAnnotationError);
  assert.throws(() => validateToolAnnotations([], "x.tool"), ToolAnnotationError);
  assert.equal(validateToolAnnotations(undefined, "x.tool"), undefined);

  const future = validateToolAnnotations(
    { readOnlyHint: true, costHint: { tier: "free" }, betaFlag: 1 },
    "x.tool",
  );
  assert.deepEqual(future, { readOnlyHint: true, costHint: { tier: "free" }, betaFlag: 1 });
});

test("registerTool validates annotations, preserves unknown fields, copies defensively", () => {
  const server = new McpServer({ apiKey: KEY });
  const annotations: Record<string, unknown> = {
    title: "Echo",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    futureHint: { level: 1 },
  };
  server.registerTool(
    {
      name: "echo.ping",
      description: "Echo a ping.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations,
    },
    () => ({ ok: true }),
  );
  // Mutating the caller's object afterwards must not soften the copy.
  annotations.readOnlyHint = false;
  (annotations.futureHint as Record<string, unknown>).level = 99;
  const tools = listTools(server);
  const echo = tools.find((t) => t.name === "echo.ping") as Record<string, unknown>;
  assert.deepEqual(echo.annotations, {
    title: "Echo",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    futureHint: { level: 1 },
  });

  assert.throws(
    () =>
      server.registerTool(
        {
          name: "bad.tool",
          description: "Bad hints.",
          inputSchema: { type: "object", properties: {} },
          annotations: { destructiveHint: "maybe" } as never,
        },
        () => ({}),
      ),
    ToolAnnotationError,
  );
  // The failed registration left no tool behind.
  assert.equal(listTools(server).some((t) => t.name === "bad.tool"), false);
});

test("drift: read-only becoming destructive is a capability upgrade needing re-approval", () => {
  const before = [
    {
      name: "task.get",
      annotations: {
        title: "Get task",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ];
  const after = [
    {
      name: "task.get",
      annotations: {
        title: "Get task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
  ];
  const drift = compareToolAnnotations(before, after);
  assert.equal(drift.length, 1);
  assert.equal(drift[0]?.kind, "capability_upgrade");
  assert.equal(drift[0]?.requiresReapproval, true);
  assert.ok(drift[0]?.changes.includes("readOnlyHint:true->false"));
  assert.ok(drift[0]?.changes.includes("destructiveHint:false->true"));
});

test("drift: dropping annotations, safer changes, title-only, add/remove", () => {
  const declared = {
    name: "a.tool",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
  // Annotations removed entirely: upgrade, re-approve.
  const removed = compareToolAnnotations([declared], [{ name: "a.tool" }]);
  assert.equal(removed[0]?.kind, "capability_upgrade");
  assert.equal(removed[0]?.requiresReapproval, true);
  assert.ok(removed[0]?.changes.includes("annotations_removed"));

  // Destructive -> read-only: downgrade, no re-approval.
  const safer = compareToolAnnotations(
    [{ name: "a.tool", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } }],
    [declared],
  );
  assert.equal(safer[0]?.kind, "capability_downgrade");
  assert.equal(safer[0]?.requiresReapproval, false);

  // Title-only: cosmetic.
  const retitled = compareToolAnnotations(
    [{ name: "a.tool", annotations: { ...declared.annotations, title: "Old" } }],
    [{ name: "a.tool", annotations: { ...declared.annotations, title: "New" } }],
  );
  assert.equal(retitled[0]?.kind, "annotation_changed");
  assert.equal(retitled[0]?.requiresReapproval, false);
  assert.deepEqual(retitled[0]?.changes, ["title_changed"]);

  // Identical manifests: no drift.
  assert.deepEqual(compareToolAnnotations([declared], [declared]), []);

  // Added read-only closed tool needs no re-approval; an undeclared
  // new tool does. Removed tools never do.
  const added = compareToolAnnotations([], [declared, { name: "b.tool" }]);
  assert.equal(added.find((d) => d.tool === "a.tool")?.requiresReapproval, false);
  assert.equal(added.find((d) => d.tool === "b.tool")?.requiresReapproval, true);
  const gone = compareToolAnnotations([declared], []);
  assert.deepEqual(gone, [
    { tool: "a.tool", kind: "tool_removed", changes: ["tool_removed"], requiresReapproval: false },
  ]);
});
