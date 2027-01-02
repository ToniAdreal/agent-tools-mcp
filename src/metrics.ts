/**
 * In-process metrics aggregation and Prometheus text exposition.
 *
 * The audit log answers "what happened on this one call"; metrics answer
 * "how is this tool behaving" — per-tool call counters by classified
 * outcome and a latency histogram, so an operator can alert on error
 * rate or p95 without shipping the audit ring anywhere first.
 *
 * Cardinality is bounded by construction. Only the label keys
 * `tool`, `action`, `outcome`, and `kind` are emitted by default;
 * extra label keys must be allowlisted at construction and anything
 * else fails closed instead of silently creating a new dimension.
 * The number of distinct series (counter series + histogram series)
 * is capped (`maxSeries`, default 256): once the cap is reached, a
 * call for a tool with no series yet folds into the `__overflow__`
 * tool bucket and is counted in `overflowedObservations` — never
 * dropped silently, never allowed to blow up the scrape. Overflow
 * series keep `outcome` and `kind` (so error and replay accounting
 * survives folding) but collapse `action` and extra labels, which
 * bounds the reserved overflow space to 21 series; that space is
 * reserved up front so the cap is hard, not aspirational. The tool
 * name `__overflow__` is reserved and refused as an observation.
 *
 * Call classification (`kind`): an idempotency replay is `replayed`
 * (counted, but excluded from the latency histogram — it did not
 * execute, so its near-zero duration must not flatter the tool's
 * latency); a call refused or abandoned by cancellation
 * (`REQUEST_CANCELLED`, `TASK_CANCELLED`, `ELICITATION_CANCELLED`)
 * is `cancelled`; everything else is `executed`. Error rate is
 * computed over non-replay calls only.
 *
 * Honest boundary: aggregation is process memory. A restart resets
 * every counter (Prometheus `rate()` handles counter resets), and
 * nothing here runs a Prometheus server or an HTTP endpoint — the
 * embedder serves `exportPrometheus()` from its own `/metrics`
 * route, exactly as it serves the OAuth metadata document.
 */

import type { AuditAction, ToolCallAuditRecord, ToolCallOutcome } from "./audit.js";
import type { BackpressureStats } from "./backpressure.js";

export const METRICS_OVERFLOW_TOOL = "__overflow__";
export const DEFAULT_METRICS_MAX_SERIES = 256;
export const DEFAULT_LATENCY_BUCKETS_MS: readonly number[] = [
  1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000,
];

const ACTIONS: ReadonlySet<string> = new Set([
  "TOOL_CALL",
  "RESOURCE_READ",
  "PROMPT_GET",
  "ELICITATION",
  "ROOTS_LIST",
  "SAMPLING",
  "MCP_TASK",
]);
const OUTCOMES: ReadonlySet<string> = new Set([
  "SUCCESS",
  "AUTH_FAILED",
  "UNKNOWN_TOOL",
  "INVALID_ARGUMENTS",
  "TOOL_EXECUTION_FAILED",
  "RATE_LIMITED",
]);
const CANCELLED_CODES: ReadonlySet<string> = new Set([
  "REQUEST_CANCELLED",
  "TASK_CANCELLED",
  "ELICITATION_CANCELLED",
]);
const BUILTIN_LABEL_KEYS: ReadonlySet<string> = new Set(["tool", "action", "outcome", "kind"]);
const LABEL_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export type MetricsErrorCode =
  | "METRICS_INVALID_CONFIG"
  | "METRICS_INVALID_OBSERVATION"
  | "METRICS_LABEL_NOT_ALLOWED";

export class MetricsError extends Error {
  readonly code: MetricsErrorCode;
  constructor(code: MetricsErrorCode, message: string) {
    super(message);
    this.name = "MetricsError";
    this.code = code;
  }
}

export type CallKind = "executed" | "replayed" | "cancelled";

export interface MetricsOptions {
  /**
   * Cap on distinct series (counter + histogram). Default 256.
   * Must leave room for the reserved overflow series.
   */
  maxSeries?: number;
  /** Latency histogram bucket upper bounds in ms, strictly increasing. */
  latencyBucketsMs?: readonly number[];
  /**
   * Extra label keys an observation may carry beyond the built-ins.
   * Each distinct value multiplies series, so allowlist sparingly;
   * the series cap still applies.
   */
  allowedLabelKeys?: readonly string[];
}

export interface MetricsObservation {
  /** Tool / target label as audited (never an argument value). */
  tool: string;
  action?: AuditAction;
  outcome: ToolCallOutcome;
  durationMs: number;
  idempotencyStatus?: ToolCallAuditRecord["idempotencyStatus"];
  errorCode?: string;
  /** Extra labels; every key must be allowlisted at construction. */
  labels?: Record<string, string>;
}

export interface ToolMetricsSnapshot {
  tool: string;
  /** All observations for this tool, replays included. */
  calls: number;
  executedCalls: number;
  replayedCalls: number;
  cancelledCalls: number;
  /** Non-replay calls whose outcome was not SUCCESS. */
  errors: number;
  /** errors / (executed + cancelled); null when that denominator is 0. */
  errorRate: number | null;
  latency: {
    /** Histogram observations (replays excluded). */
    count: number;
    sumMs: number;
    meanMs: number | null;
    /** Cumulative counts per bucket bound, Prometheus `le` semantics. */
    buckets: { leMs: number; count: number }[];
  };
}

export interface MetricsSnapshot {
  series: number;
  maxSeries: number;
  /** Observations folded into `__overflow__` by the series cap. */
  overflowedObservations: number;
  tools: ToolMetricsSnapshot[];
}

interface CounterSeries {
  labels: Record<string, string>;
  value: number;
}
interface HistogramSeries {
  labels: Record<string, string>;
  /** Per-bucket (non-cumulative) counts, length = bounds length. */
  bucketCounts: number[];
  /** Observations above the largest bound. */
  aboveCount: number;
  sumMs: number;
  count: number;
}

function validateLabelValue(key: string, value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 128) {
    throw new MetricsError(
      "METRICS_INVALID_OBSERVATION",
      `label ${key} must be a non-empty string of at most 128 characters`,
    );
  }
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      throw new MetricsError(
        "METRICS_INVALID_OBSERVATION",
        `label ${key} contains a control character`,
      );
    }
  }
  return value;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLabels(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  return `{${keys.map((k) => `${k}="${escapeLabelValue(labels[k] as string)}"`).join(",")}}`;
}

function seriesKey(labels: Record<string, string>): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k] as string}`)
    .join("\u0000");
}

/** Seconds with trailing zeros trimmed, Prometheus float style. */
function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  if (Number.isInteger(seconds)) return String(seconds);
  return seconds.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

export class MetricsRegistry {
  readonly maxSeries: number;
  readonly latencyBucketsMs: readonly number[];
  private readonly allowedLabelKeys: ReadonlySet<string>;
  private readonly counters = new Map<string, CounterSeries>();
  private readonly histograms = new Map<string, HistogramSeries>();
  private overflowed = 0;
  private backpressureSource: (() => BackpressureStats) | null = null;

  constructor(options: MetricsOptions = {}) {
    const maxSeries = options.maxSeries ?? DEFAULT_METRICS_MAX_SERIES;
    if (!Number.isInteger(maxSeries) || maxSeries < 24) {
      throw new MetricsError(
        "METRICS_INVALID_CONFIG",
        `maxSeries must be an integer >= 24 (21 reserved overflow series plus room to admit work), got ${String(maxSeries)}`,
      );
    }
    this.maxSeries = maxSeries;
    const buckets = options.latencyBucketsMs ?? DEFAULT_LATENCY_BUCKETS_MS;
    if (!Array.isArray(buckets) || buckets.length === 0 || buckets.length > 32) {
      throw new MetricsError(
        "METRICS_INVALID_CONFIG",
        "latencyBucketsMs must declare between 1 and 32 bucket bounds",
      );
    }
    for (let i = 0; i < buckets.length; i += 1) {
      const bound = buckets[i] as number;
      if (typeof bound !== "number" || !Number.isFinite(bound) || bound <= 0) {
        throw new MetricsError(
          "METRICS_INVALID_CONFIG",
          `latency bucket bound must be a positive finite number, got ${String(bound)}`,
        );
      }
      if (i > 0 && bound <= (buckets[i - 1] as number)) {
        throw new MetricsError(
          "METRICS_INVALID_CONFIG",
          "latencyBucketsMs must be strictly increasing",
        );
      }
    }
    this.latencyBucketsMs = [...buckets];
    const allowed = new Set<string>();
    for (const key of options.allowedLabelKeys ?? []) {
      if (typeof key !== "string" || !LABEL_KEY_PATTERN.test(key) || BUILTIN_LABEL_KEYS.has(key)) {
        throw new MetricsError(
          "METRICS_INVALID_CONFIG",
          `allowedLabelKeys entry is not a usable extra label key: ${String(key)}`,
        );
      }
      allowed.add(key);
    }
    this.allowedLabelKeys = allowed;
  }

  get seriesCount(): number {
    return this.counters.size + this.histograms.size;
  }

  get overflowedObservations(): number {
    return this.overflowed;
  }

  /**
   * Attach the bounded inbound queue whose depth and refusal
   * counters join the Prometheus exposition as gauges/counters
   * (no per-tool or per-principal labels, so cardinality stays
   * fixed). Pass null to detach.
   */
  setBackpressureSource(source: (() => BackpressureStats) | null): void {
    this.backpressureSource = source;
  }

  /** Classify one observation; exported for embedders mirroring the rule. */
  static classify(observation: {
    idempotencyStatus?: ToolCallAuditRecord["idempotencyStatus"];
    errorCode?: string;
  }): CallKind {
    if (observation.idempotencyStatus === "replayed") return "replayed";
    if (observation.errorCode !== undefined && CANCELLED_CODES.has(observation.errorCode)) {
      return "cancelled";
    }
    return "executed";
  }

  observe(observation: MetricsObservation): void {
    const tool = validateLabelValue("tool", observation.tool);
    const action = observation.action ?? "TOOL_CALL";
    if (!ACTIONS.has(action)) {
      throw new MetricsError("METRICS_INVALID_OBSERVATION", `unknown action: ${String(action)}`);
    }
    if (!OUTCOMES.has(observation.outcome)) {
      throw new MetricsError(
        "METRICS_INVALID_OBSERVATION",
        `unknown outcome: ${String(observation.outcome)}`,
      );
    }
    const durationMs = observation.durationMs;
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
      throw new MetricsError(
        "METRICS_INVALID_OBSERVATION",
        `durationMs must be a finite number >= 0, got ${String(durationMs)}`,
      );
    }
    const extra: Record<string, string> = {};
    for (const [key, value] of Object.entries(observation.labels ?? {})) {
      if (!this.allowedLabelKeys.has(key)) {
        throw new MetricsError(
          "METRICS_LABEL_NOT_ALLOWED",
          `label key ${key} is not allowlisted; refusing to create a new dimension`,
        );
      }
      extra[key] = validateLabelValue(key, value);
    }
    const kind = MetricsRegistry.classify(observation);
    const counterLabels = { tool, action, outcome: observation.outcome, kind, ...extra };
    const histogramLabels = { tool, action, kind, ...extra };

    // Decide folding before mutating anything: if either series is new
    // and admitting it would break the cap (reserving room for the
    // overflow series themselves), the whole observation folds to the
    // overflow tool so counter and histogram stay consistent.
    const counterKey = seriesKey(counterLabels);
    const histogramKey = seriesKey(histogramLabels);
    const needsCounter = !this.counters.has(counterKey);
    const needsHistogram = kind !== "replayed" && !this.histograms.has(histogramKey);
    const newSeries = (needsCounter ? 1 : 0) + (needsHistogram ? 1 : 0);
    if (tool === METRICS_OVERFLOW_TOOL) {
      throw new MetricsError(
        "METRICS_INVALID_OBSERVATION",
        `tool name ${METRICS_OVERFLOW_TOOL} is reserved for cardinality overflow`,
      );
    }
    const overflowCounterLabels = {
      tool: METRICS_OVERFLOW_TOOL,
      action: METRICS_OVERFLOW_TOOL,
      outcome: observation.outcome,
      kind,
    };
    const overflowHistogramLabels = {
      tool: METRICS_OVERFLOW_TOOL,
      action: METRICS_OVERFLOW_TOOL,
      kind,
    };
    // Reserved overflow space: 18 counter combos (6 outcomes x 3
    // kinds) + 3 histogram combos (3 kinds), minus those already
    // created. Normal series are admitted only while the full
    // remaining overflow space still fits under the cap.
    const existingOverflow =
      [...this.counters.values()].filter((s) => s.labels.tool === METRICS_OVERFLOW_TOOL).length +
      [...this.histograms.values()].filter((s) => s.labels.tool === METRICS_OVERFLOW_TOOL).length;
    const overflowReserve = 21 - existingOverflow;
    let folded = false;
    if (newSeries > 0 && this.seriesCount + newSeries + overflowReserve > this.maxSeries) {
      folded = true;
    }
    if (folded) {
      this.overflowed += 1;
      this.incrementCounter(overflowCounterLabels);
      if (kind !== "replayed") this.recordLatency(overflowHistogramLabels, durationMs);
      return;
    }
    this.incrementCounter(counterLabels);
    if (kind !== "replayed") this.recordLatency(histogramLabels, durationMs);
  }

  /** Feed one audit record straight into the aggregates. */
  observeAudit(record: ToolCallAuditRecord): void {
    this.observe({
      tool: record.tool,
      action: record.action,
      outcome: record.outcome,
      durationMs: record.durationMs,
      ...(record.idempotencyStatus !== undefined
        ? { idempotencyStatus: record.idempotencyStatus }
        : {}),
      ...(record.errorCode !== undefined ? { errorCode: record.errorCode } : {}),
    });
  }

  private incrementCounter(labels: Record<string, string>): void {
    const key = seriesKey(labels);
    const existing = this.counters.get(key);
    if (existing !== undefined) existing.value += 1;
    else this.counters.set(key, { labels: { ...labels }, value: 1 });
  }

  private recordLatency(labels: Record<string, string>, durationMs: number): void {
    const key = seriesKey(labels);
    let series = this.histograms.get(key);
    if (series === undefined) {
      series = {
        labels: { ...labels },
        bucketCounts: this.latencyBucketsMs.map(() => 0),
        aboveCount: 0,
        sumMs: 0,
        count: 0,
      };
      this.histograms.set(key, series);
    }
    // First bound >= duration owns the observation; an observation
    // exactly at a bound lands in that bound's bucket (le semantics).
    const index = this.latencyBucketsMs.findIndex((bound) => durationMs <= bound);
    if (index === -1) series.aboveCount += 1;
    else series.bucketCounts[index] = (series.bucketCounts[index] as number) + 1;
    series.sumMs += durationMs;
    series.count += 1;
  }

  snapshot(): MetricsSnapshot {
    const byTool = new Map<string, ToolMetricsSnapshot & { bucketCounts: number[] }>();
    const ensure = (tool: string) => {
      let entry = byTool.get(tool);
      if (entry === undefined) {
        entry = {
          tool,
          calls: 0,
          executedCalls: 0,
          replayedCalls: 0,
          cancelledCalls: 0,
          errors: 0,
          errorRate: null,
          latency: {
            count: 0,
            sumMs: 0,
            meanMs: null,
            buckets: this.latencyBucketsMs.map((leMs) => ({ leMs, count: 0 })),
          },
          bucketCounts: this.latencyBucketsMs.map(() => 0),
        };
        byTool.set(tool, entry);
      }
      return entry;
    };
    for (const series of this.counters.values()) {
      const entry = ensure(series.labels.tool as string);
      entry.calls += series.value;
      if (series.labels.kind === "replayed") entry.replayedCalls += series.value;
      else if (series.labels.kind === "cancelled") entry.cancelledCalls += series.value;
      else entry.executedCalls += series.value;
      if (series.labels.kind !== "replayed" && series.labels.outcome !== "SUCCESS") {
        entry.errors += series.value;
      }
    }
    for (const series of this.histograms.values()) {
      const entry = ensure(series.labels.tool as string);
      entry.latency.count += series.count;
      entry.latency.sumMs += series.sumMs;
      series.bucketCounts.forEach((count, i) => {
        entry.bucketCounts[i] = (entry.bucketCounts[i] as number) + count;
      });
    }
    const tools = [...byTool.values()]
      .sort((a, b) => a.tool.localeCompare(b.tool))
      .map(({ bucketCounts, ...entry }) => {
        const denominator = entry.executedCalls + entry.cancelledCalls;
        entry.errorRate = denominator === 0 ? null : entry.errors / denominator;
        entry.latency.meanMs =
          entry.latency.count === 0 ? null : entry.latency.sumMs / entry.latency.count;
        let cumulative = 0;
        entry.latency.buckets = this.latencyBucketsMs.map((leMs, i) => {
          cumulative += bucketCounts[i] as number;
          return { leMs, count: cumulative };
        });
        return entry;
      });
    return {
      series: this.seriesCount,
      maxSeries: this.maxSeries,
      overflowedObservations: this.overflowed,
      tools,
    };
  }

  /**
   * Prometheus text exposition (version 0.0.4 shape): HELP/TYPE per
   * family, counters monotonic, histogram buckets cumulative with
   * `le` in seconds and a `+Inf` bucket equal to `_count`.
   */
  exportPrometheus(): string {
    const lines: string[] = [];
    lines.push(
      "# HELP mcp_tool_calls_total MCP guarded calls by tool, action, outcome, and kind.",
      "# TYPE mcp_tool_calls_total counter",
    );
    const counterSeries = [...this.counters.values()].sort((a, b) =>
      seriesKey(a.labels).localeCompare(seriesKey(b.labels)),
    );
    for (const series of counterSeries) {
      lines.push(`mcp_tool_calls_total${formatLabels(series.labels)} ${series.value}`);
    }
    lines.push(
      "# HELP mcp_tool_call_duration_seconds MCP call latency in seconds; idempotency replays are excluded.",
      "# TYPE mcp_tool_call_duration_seconds histogram",
    );
    const histogramSeries = [...this.histograms.values()].sort((a, b) =>
      seriesKey(a.labels).localeCompare(seriesKey(b.labels)),
    );
    for (const series of histogramSeries) {
      let cumulative = 0;
      this.latencyBucketsMs.forEach((boundMs, i) => {
        cumulative += series.bucketCounts[i] as number;
        lines.push(
          `mcp_tool_call_duration_seconds_bucket${formatLabels({ ...series.labels, le: formatSeconds(boundMs) })} ${cumulative}`,
        );
      });
      lines.push(
        `mcp_tool_call_duration_seconds_bucket${formatLabels({ ...series.labels, le: "+Inf" })} ${series.count}`,
        `mcp_tool_call_duration_seconds_sum${formatLabels(series.labels)} ${formatSeconds(series.sumMs)}`,
        `mcp_tool_call_duration_seconds_count${formatLabels(series.labels)} ${series.count}`,
      );
    }
    lines.push(
      "# HELP mcp_metrics_overflowed_observations_total Observations folded into the __overflow__ tool by the series cap.",
      "# TYPE mcp_metrics_overflowed_observations_total counter",
      `mcp_metrics_overflowed_observations_total ${this.overflowed}`,
      "# HELP mcp_metrics_series Distinct metric series currently retained.",
      "# TYPE mcp_metrics_series gauge",
      `mcp_metrics_series ${this.seriesCount}`,
    );
    if (this.backpressureSource !== null) {
      const queue = this.backpressureSource();
      lines.push(
        "# HELP mcp_backpressure_in_flight Tool calls currently holding an execution slot.",
        "# TYPE mcp_backpressure_in_flight gauge",
        `mcp_backpressure_in_flight ${queue.inFlight}`,
        "# HELP mcp_backpressure_queued Tool calls currently waiting for an execution slot.",
        "# TYPE mcp_backpressure_queued gauge",
        `mcp_backpressure_queued ${queue.queued}`,
        "# HELP mcp_backpressure_rejected_total Tool calls refused with SERVER_OVERLOADED at admission.",
        "# TYPE mcp_backpressure_rejected_total counter",
        `mcp_backpressure_rejected_total ${queue.rejectedOverloaded}`,
        "# HELP mcp_backpressure_wait_timeouts_total Queued tool calls that timed out waiting and never ran.",
        "# TYPE mcp_backpressure_wait_timeouts_total counter",
        `mcp_backpressure_wait_timeouts_total ${queue.waitTimeouts}`,
        "# HELP mcp_backpressure_cancelled_waiters_total Queued tool calls cancelled while waiting.",
        "# TYPE mcp_backpressure_cancelled_waiters_total counter",
        `mcp_backpressure_cancelled_waiters_total ${queue.cancelledWaiters}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }
}
