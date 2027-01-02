import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "../src/server.js";
import {
  METRICS_OVERFLOW_TOOL,
  MetricsError,
  MetricsRegistry,
} from "../src/metrics.js";

const KEY = "metrics-test-key";

function toolSnapshot(registry: MetricsRegistry, tool: string) {
  const entry = registry.snapshot().tools.find((t) => t.tool === tool);
  assert.notEqual(entry, undefined, `expected snapshot entry for ${tool}`);
  return entry as NonNullable<typeof entry>;
}

test("counters and error rate recompute from observations", () => {
  const registry = new MetricsRegistry();
  for (let i = 0; i < 3; i += 1) {
    registry.observe({ tool: "task.create", outcome: "SUCCESS", durationMs: 10 });
  }
  registry.observe({ tool: "task.create", outcome: "TOOL_EXECUTION_FAILED", durationMs: 30 });
  registry.observe({ tool: "escrow.quote", outcome: "AUTH_FAILED", durationMs: 1 });
  const create = toolSnapshot(registry, "task.create");
  assert.equal(create.calls, 4);
  assert.equal(create.executedCalls, 4);
  assert.equal(create.errors, 1);
  assert.equal(create.errorRate, 0.25);
  assert.equal(create.latency.count, 4);
  assert.equal(create.latency.sumMs, 60);
  assert.equal(create.latency.meanMs, 15);
  assert.equal(toolSnapshot(registry, "escrow.quote").errorRate, 1);
});

test("histogram buckets are cumulative with le semantics at exact bounds", () => {
  const registry = new MetricsRegistry({ latencyBucketsMs: [10, 50, 100] });
  for (const durationMs of [5, 10, 50, 51, 5000]) {
    registry.observe({ tool: "t", outcome: "SUCCESS", durationMs });
  }
  const entry = toolSnapshot(registry, "t");
  // 5 and exactly-10 land in le=10; exactly-50 in le=50; 51 and 5000 above.
  assert.deepEqual(entry.latency.buckets, [
    { leMs: 10, count: 2 },
    { leMs: 50, count: 3 },
    { leMs: 100, count: 4 },
  ]);
  assert.equal(entry.latency.count, 5);
  const text = registry.exportPrometheus();
  assert.match(text, /mcp_tool_call_duration_seconds_bucket\{[^}]*le="0\.01"[^}]*\} 2/);
  assert.match(text, /mcp_tool_call_duration_seconds_bucket\{[^}]*le="\+Inf"[^}]*\} 5/);
  assert.match(text, /mcp_tool_call_duration_seconds_count\{[^}]*\} 5/);
  assert.match(text, /mcp_tool_call_duration_seconds_sum\{[^}]*\} 5\.116/);
});

test("prometheus exposition carries HELP/TYPE and monotonic counters", () => {
  const registry = new MetricsRegistry();
  registry.observe({ tool: "task.create", outcome: "SUCCESS", durationMs: 2 });
  registry.observe({ tool: "task.create", outcome: "SUCCESS", durationMs: 2 });
  const text = registry.exportPrometheus();
  assert.match(text, /# HELP mcp_tool_calls_total /);
  assert.match(text, /# TYPE mcp_tool_calls_total counter/);
  assert.match(text, /# TYPE mcp_tool_call_duration_seconds histogram/);
  assert.match(
    text,
    /mcp_tool_calls_total\{action="TOOL_CALL",kind="executed",outcome="SUCCESS",tool="task\.create"\} 2/,
  );
  assert.match(text, /mcp_metrics_overflowed_observations_total 0/);
  assert.ok(text.endsWith("\n"));
});

test("replayed calls count separately and stay out of latency", () => {
  const registry = new MetricsRegistry();
  registry.observe({ tool: "task.create", outcome: "SUCCESS", durationMs: 40 });
  registry.observe({
    tool: "task.create",
    outcome: "SUCCESS",
    durationMs: 0,
    idempotencyStatus: "replayed",
  });
  registry.observe({
    tool: "task.create",
    outcome: "TOOL_EXECUTION_FAILED",
    durationMs: 20,
    idempotencyStatus: "released",
  });
  const entry = toolSnapshot(registry, "task.create");
  assert.equal(entry.calls, 3);
  assert.equal(entry.replayedCalls, 1);
  assert.equal(entry.executedCalls, 2);
  assert.equal(entry.latency.count, 2);
  assert.equal(entry.latency.sumMs, 60);
  assert.equal(entry.errorRate, 0.5);
  assert.match(registry.exportPrometheus(), /kind="replayed",outcome="SUCCESS",tool="task\.create"\} 1/);
});

test("cancelled calls are classified by name, not as generic errors only", () => {
  const registry = new MetricsRegistry();
  registry.observe({
    tool: "task.create",
    outcome: "TOOL_EXECUTION_FAILED",
    durationMs: 100,
    errorCode: "TASK_CANCELLED",
  });
  registry.observe({
    tool: "task.create",
    outcome: "TOOL_EXECUTION_FAILED",
    durationMs: 5,
    errorCode: "REQUEST_CANCELLED",
  });
  registry.observe({ tool: "task.create", outcome: "SUCCESS", durationMs: 5 });
  const entry = toolSnapshot(registry, "task.create");
  assert.equal(entry.cancelledCalls, 2);
  assert.equal(entry.executedCalls, 1);
  assert.equal(entry.errors, 2);
  assert.equal(entry.errorRate, 2 / 3);
  assert.match(registry.exportPrometheus(), /kind="cancelled"/);
  assert.equal(
    MetricsRegistry.classify({ errorCode: "ELICITATION_CANCELLED" }),
    "cancelled",
  );
  assert.equal(MetricsRegistry.classify({ errorCode: "VALIDATION" }), "executed");
});

test("series cap folds a tool-name flood into overflow without dropping", () => {
  const registry = new MetricsRegistry({ maxSeries: 24 });
  // First tool admitted (counter + histogram = 2, plus 21 reserved).
  registry.observe({ tool: "real.tool", outcome: "SUCCESS", durationMs: 1 });
  for (let i = 0; i < 50; i += 1) {
    registry.observe({ tool: `flood.${i}`, outcome: "SUCCESS", durationMs: 1 });
  }
  const snapshot = registry.snapshot();
  assert.ok(snapshot.series <= 24, `series ${snapshot.series} exceeds cap`);
  assert.equal(snapshot.overflowedObservations, 50);
  assert.equal(toolSnapshot(registry, "real.tool").calls, 1);
  const overflow = toolSnapshot(registry, METRICS_OVERFLOW_TOOL);
  assert.equal(overflow.calls, 50);
  assert.equal(overflow.latency.count, 50);
  // Total calls preserved: nothing silently dropped.
  assert.equal(
    snapshot.tools.reduce((sum, t) => sum + t.calls, 0),
    51,
  );
  assert.match(registry.exportPrometheus(), /mcp_metrics_overflowed_observations_total 50/);
});

test("overflow keeps outcome and kind accounting under the cap", () => {
  const registry = new MetricsRegistry({ maxSeries: 24 });
  registry.observe({ tool: "real.tool", outcome: "SUCCESS", durationMs: 1 });
  registry.observe({ tool: "flood.a", outcome: "TOOL_EXECUTION_FAILED", durationMs: 1 });
  registry.observe({
    tool: "flood.b",
    outcome: "SUCCESS",
    durationMs: 0,
    idempotencyStatus: "replayed",
  });
  registry.observe({
    tool: "flood.c",
    outcome: "TOOL_EXECUTION_FAILED",
    durationMs: 1,
    errorCode: "TASK_CANCELLED",
  });
  // flood.b's replay needs only a counter series, which still fits
  // beside the reserved overflow space, so it is admitted by name;
  // flood.a and flood.c fold and keep their outcome/kind accounting.
  assert.equal(toolSnapshot(registry, "flood.b").replayedCalls, 1);
  const overflow = toolSnapshot(registry, METRICS_OVERFLOW_TOOL);
  assert.equal(overflow.calls, 2);
  assert.equal(overflow.errors, 2);
  assert.equal(overflow.cancelledCalls, 1);
  assert.ok(registry.snapshot().series <= 24);
});

test("label keys outside the allowlist fail closed", () => {
  const registry = new MetricsRegistry();
  assert.throws(
    () =>
      registry.observe({
        tool: "t",
        outcome: "SUCCESS",
        durationMs: 1,
        labels: { user_id: "u-123" },
      }),
    (error: unknown) =>
      error instanceof MetricsError && error.code === "METRICS_LABEL_NOT_ALLOWED",
  );
  assert.equal(registry.snapshot().tools.length, 0);
  const allowed = new MetricsRegistry({ allowedLabelKeys: ["region"] });
  allowed.observe({
    tool: "t",
    outcome: "SUCCESS",
    durationMs: 1,
    labels: { region: "eu" },
  });
  assert.match(allowed.exportPrometheus(), /region="eu"/);
});

test("malformed observations and config fail closed", () => {
  const registry = new MetricsRegistry();
  for (const bad of [
    { tool: "", outcome: "SUCCESS" as const, durationMs: 1 },
    { tool: "t", outcome: "SUCCESS" as const, durationMs: -1 },
    { tool: "t", outcome: "SUCCESS" as const, durationMs: Number.NaN },
    { tool: METRICS_OVERFLOW_TOOL, outcome: "SUCCESS" as const, durationMs: 1 },
  ]) {
    assert.throws(
      () => registry.observe(bad),
      (error: unknown) =>
        error instanceof MetricsError && error.code === "METRICS_INVALID_OBSERVATION",
    );
  }
  assert.throws(
    () => registry.observe({ tool: "t", outcome: "NOPE" as never, durationMs: 1 }),
    MetricsError,
  );
  for (const options of [
    { maxSeries: 10 },
    { latencyBucketsMs: [] },
    { latencyBucketsMs: [50, 50] },
    { latencyBucketsMs: [0] },
    { allowedLabelKeys: ["tool"] },
    { allowedLabelKeys: ["not a key"] },
  ]) {
    assert.throws(
      () => new MetricsRegistry(options),
      (error: unknown) =>
        error instanceof MetricsError && error.code === "METRICS_INVALID_CONFIG",
    );
  }
});

test("label values are escaped in exposition", () => {
  const registry = new MetricsRegistry();
  registry.observe({ tool: 'weird"tool\\name', outcome: "SUCCESS", durationMs: 1 });
  assert.match(registry.exportPrometheus(), /tool="weird\\"tool\\\\name"/);
});

test("server feeds every audit record into metrics, replay included", () => {
  const server = new McpServer({ apiKey: KEY });
  const call = (id: number, name: string, args: unknown, meta?: Record<string, unknown>) =>
    server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, apiKey: KEY, arguments: args, ...(meta ? { _meta: meta } : {}) },
      }),
    );
  call(1, "task.create", { title: "One", amountCents: 100 }, { idempotencyKey: "m-1" });
  call(2, "task.create", { title: "One", amountCents: 100 }, { idempotencyKey: "m-1" });
  call(3, "escrow.quote", { amountCents: 1000 });
  call(4, "no.such.tool", {});
  const snapshot = server.metricsSnapshot();
  assert.notEqual(snapshot, null);
  const create = snapshot?.tools.find((t) => t.tool === "task.create");
  assert.equal(create?.calls, 2);
  assert.equal(create?.replayedCalls, 1);
  assert.equal(create?.latency.count, 1);
  const unknown = snapshot?.tools.find((t) => t.tool === "no.such.tool");
  assert.equal(unknown?.errors, 1);
  assert.equal(unknown?.errorRate, 1);
  assert.match(server.exportMetricsPrometheus(), /mcp_tool_calls_total/);
  // Metrics totals reconcile with the audit ring.
  assert.equal(
    snapshot?.tools.reduce((sum, t) => sum + t.calls, 0),
    server.auditEntries().length,
  );
});

test("metrics can be disabled and tuned through server options", () => {
  const disabled = new McpServer({ apiKey: KEY, metrics: false });
  disabled.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "escrow.quote", apiKey: KEY, arguments: { amountCents: 1 } },
    }),
  );
  assert.equal(disabled.metricsSnapshot(), null);
  assert.equal(disabled.exportMetricsPrometheus(), "");
  assert.throws(
    () => new McpServer({ apiKey: KEY, metrics: { maxSeries: 3 } }),
    MetricsError,
  );
});

test("empty registry snapshot has no invented tools or rates", () => {
  const registry = new MetricsRegistry();
  const snapshot = registry.snapshot();
  assert.deepEqual(snapshot.tools, []);
  assert.equal(snapshot.series, 0);
  assert.match(registry.exportPrometheus(), /mcp_metrics_series 0/);
  registry.observe({
    tool: "only.replay",
    outcome: "SUCCESS",
    durationMs: 0,
    idempotencyStatus: "replayed",
  });
  const entry = toolSnapshot(registry, "only.replay");
  assert.equal(entry.errorRate, null);
  assert.equal(entry.latency.meanMs, null);
});
