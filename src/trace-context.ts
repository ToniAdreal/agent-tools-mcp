/**
 * W3C Trace Context propagation for `tools/call`.
 *
 * A client that is already inside a distributed trace sends
 * `params._meta.traceparent` (and optionally
 * `params._meta.tracestate`) with the call. The server validates the
 * header strictly, mints a child span id for the tool execution, and
 * links everything the call produces back to the caller's trace:
 * the audit record carries `traceId` / `spanId` / `parentSpanId` /
 * `sampled`, progress and log notifications carry the child
 * `traceparent` in their params `_meta`, and the tool result
 * returns the child `traceparent` (plus the propagated
 * `tracestate`) in its `_meta` so the caller can parent its next
 * span correctly.
 *
 * A malformed context is named, never silently dropped and never
 * fatal: following the W3C specification's ignore-invalid rule the
 * request still runs, but the audit record and the result `_meta`
 * carry `INVALID_TRACE_CONTEXT` with the reason, so a client
 * sending a broken header can see that its trace broke at this
 * boundary instead of wondering where the span went.
 *
 * The sampled flag is respected as a marking, not a switch:
 * `sampled=0` calls still execute and still audit (the audit log
 * is this server's own record, not a sampled trace export), with
 * `sampled: false` on the record and flags `00` on every
 * propagated header. Trace parsing runs before authentication and
 * rate limiting and grants nothing: an over-limit or
 * unauthenticated call is rejected exactly as before, with the
 * trace ids on its audit record.
 *
 * Honest boundary: this is context propagation and audit
 * correlation only. No spans are exported (no OTLP), no sampling
 * decision is made here, and this is not a complete OpenTelemetry
 * implementation.
 */

import { randomBytes } from "node:crypto";

/** Named code for a malformed trace context, carried in audit + `_meta`. */
export const INVALID_TRACE_CONTEXT = "INVALID_TRACE_CONTEXT";

/** W3C tracestate ceiling: at most 512 characters on the wire. */
export const TRACESTATE_MAX_LENGTH = 512;

/** W3C tracestate ceiling: at most 32 list members. */
export const TRACESTATE_MAX_MEMBERS = 32;

/** A validated incoming trace context (the caller's span). */
export interface TraceContext {
  /** Two lowercase hex digits; `ff` is invalid, `00` is current. */
  version: string;
  /** 32 lowercase hex digits, never all zero. */
  traceId: string;
  /** The caller's span id: 16 lowercase hex digits, never all zero. */
  parentId: string;
  /** Two lowercase hex digits, as sent. */
  flags: string;
  /** Bit 0 of `flags`: the caller sampled this trace. */
  sampled: boolean;
  /** Propagated tracestate, when the caller sent a valid one. */
  tracestate?: string;
  /** True when tracestate was truncated to fit the W3C ceilings. */
  tracestateTruncated?: boolean;
}

/** The server-side child span minted for one tool call. */
export interface ChildTraceContext {
  traceId: string;
  /** The caller's span id this child hangs under. */
  parentSpanId: string;
  /** This server's span id for the call: 16 lowercase hex digits. */
  spanId: string;
  sampled: boolean;
  /** `00-<traceId>-<spanId>-<flags>`, ready to propagate onward. */
  traceparent: string;
  tracestate?: string;
  tracestateTruncated?: boolean;
}

export type TraceExtraction =
  | { kind: "none" }
  | { kind: "valid"; context: TraceContext }
  | { kind: "invalid"; code: typeof INVALID_TRACE_CONTEXT; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const HEX = /^[0-9a-f]+$/;

/**
 * Parse and strictly validate one `traceparent` header value:
 * `version-traceId-parentId-flags`, all lowercase hex, version
 * `ff` forbidden, trace-id and parent-id never all zero. Version
 * `00` must have exactly four fields; a future version may append
 * fields, which are ignored after the first four validate (the
 * W3C forward-compatibility rule). Uppercase hex is invalid, not
 * normalized — two spellings of one trace id would split a trace.
 */
export function parseTraceparent(
  value: unknown,
): { context: Omit<TraceContext, "tracestate" | "tracestateTruncated"> } | { error: string } {
  if (typeof value !== "string" || value === "") {
    return { error: "traceparent must be a non-empty string" };
  }
  if (value !== value.trim()) {
    return { error: "traceparent must not carry surrounding whitespace" };
  }
  const parts = value.split("-");
  if (parts.length < 4) {
    return { error: "traceparent must be version-traceId-parentId-flags" };
  }
  const [version, traceId, parentId, flags] = parts as [string, string, string, string];
  if (version.length !== 2 || !HEX.test(version)) {
    return { error: "traceparent version must be two lowercase hex digits" };
  }
  if (version === "ff") {
    return { error: "traceparent version ff is invalid" };
  }
  if (version === "00" && parts.length !== 4) {
    return { error: "traceparent version 00 must have exactly four fields" };
  }
  if (traceId.length !== 32 || !HEX.test(traceId)) {
    return { error: "traceparent trace-id must be 32 lowercase hex digits" };
  }
  if (/^0+$/.test(traceId)) {
    return { error: "traceparent trace-id must not be all zero" };
  }
  if (parentId.length !== 16 || !HEX.test(parentId)) {
    return { error: "traceparent parent-id must be 16 lowercase hex digits" };
  }
  if (/^0+$/.test(parentId)) {
    return { error: "traceparent parent-id must not be all zero" };
  }
  if (flags.length !== 2 || !HEX.test(flags)) {
    return { error: "traceparent flags must be two lowercase hex digits" };
  }
  return {
    context: {
      version,
      traceId,
      parentId,
      flags,
      sampled: (Number.parseInt(flags, 16) & 1) === 1,
    },
  };
}

// W3C tracestate grammar (simplified key forms, exact value rule):
// simple key `lcalpha (lcalpha|digit|_|-|*|/)*`, multi-tenant key
// with `@`, value printable ASCII except comma/equals, no trailing
// space, 1-256 chars.
const TRACESTATE_KEY =
  /^(?:[a-z][a-z0-9_\-*\/]{0,255}|[a-z0-9][a-z0-9_\-*\/]{0,240}@[a-z][a-z0-9_\-*\/]{0,13})$/;
const TRACESTATE_VALUE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;

/**
 * Parse and validate one `tracestate` header value: a comma list
 * of `key=value` members with unique keys. Unknown vendor keys are
 * preserved verbatim — propagation must not strip what it does not
 * understand. A list over the W3C ceilings (32 members, 512
 * characters) is truncated by dropping whole members from the
 * right and reported via `truncated`, never cut mid-member.
 */
export function parseTracestate(
  value: unknown,
): { value: string; truncated: boolean } | { error: string } {
  if (typeof value !== "string" || value === "") {
    return { error: "tracestate must be a non-empty string" };
  }
  const members = value.split(",").map((member) => member.trim());
  const seen = new Set<string>();
  for (const member of members) {
    const eq = member.indexOf("=");
    if (eq <= 0) {
      return { error: `tracestate member "${member}" is not key=value` };
    }
    const key = member.slice(0, eq);
    const memberValue = member.slice(eq + 1);
    if (!TRACESTATE_KEY.test(key)) {
      return { error: `tracestate key "${key}" is malformed` };
    }
    if (seen.has(key)) {
      return { error: `tracestate key "${key}" appears more than once` };
    }
    seen.add(key);
    if (!TRACESTATE_VALUE.test(memberValue)) {
      return { error: `tracestate value for "${key}" is malformed` };
    }
  }
  let kept = members;
  let truncated = false;
  if (kept.length > TRACESTATE_MAX_MEMBERS) {
    kept = kept.slice(0, TRACESTATE_MAX_MEMBERS);
    truncated = true;
  }
  while (kept.length > 1 && kept.join(",").length > TRACESTATE_MAX_LENGTH) {
    kept = kept.slice(0, -1);
    truncated = true;
  }
  if (kept.join(",").length > TRACESTATE_MAX_LENGTH) {
    return { error: "tracestate single member exceeds 512 characters" };
  }
  return { value: kept.join(","), truncated };
}

/**
 * Extract the trace context from `params._meta`. No `_meta`, or a
 * `_meta` without either header, is `none` (an untraced call is
 * normal). A `tracestate` without a `traceparent` is invalid —
 * vendor state with no trace to attach to is a client bug worth
 * naming. A malformed header of either kind makes the whole
 * context `invalid` with the reason; the caller decides policy
 * (this server runs the request and names the break).
 */
export function extractTraceContext(params: unknown): TraceExtraction {
  if (!isRecord(params) || !isRecord(params._meta)) return { kind: "none" };
  const { traceparent, tracestate } = params._meta;
  if (traceparent === undefined && tracestate === undefined) return { kind: "none" };
  if (traceparent === undefined) {
    return {
      kind: "invalid",
      code: INVALID_TRACE_CONTEXT,
      reason: "tracestate sent without traceparent",
    };
  }
  const parsed = parseTraceparent(traceparent);
  if ("error" in parsed) {
    return { kind: "invalid", code: INVALID_TRACE_CONTEXT, reason: parsed.error };
  }
  const context: TraceContext = { ...parsed.context };
  if (tracestate !== undefined) {
    const state = parseTracestate(tracestate);
    if ("error" in state) {
      return { kind: "invalid", code: INVALID_TRACE_CONTEXT, reason: state.error };
    }
    context.tracestate = state.value;
    if (state.truncated) context.tracestateTruncated = true;
  }
  return { kind: "valid", context };
}

/** Format one `traceparent` header for a span. */
export function formatTraceparent(span: {
  traceId: string;
  spanId: string;
  sampled: boolean;
}): string {
  return `00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`;
}

/** Mint a random non-zero span id (16 lowercase hex digits). */
export function generateSpanId(random: (bytes: number) => Buffer = randomBytes): string {
  for (;;) {
    const hex = random(8).toString("hex");
    if (!/^0+$/.test(hex)) return hex;
  }
}

/**
 * Mint the child span for one call under the caller's context:
 * same trace id, fresh span id, sampled flag inherited, tracestate
 * propagated verbatim. `spanId` is injectable for deterministic
 * tests; a malformed injected id is refused rather than propagated.
 */
export function childTraceContext(context: TraceContext, spanId?: string): ChildTraceContext {
  const minted = spanId ?? generateSpanId();
  if (minted.length !== 16 || !HEX.test(minted) || /^0+$/.test(minted)) {
    throw new Error(`span id must be 16 lowercase hex digits and non-zero, got ${minted}`);
  }
  return {
    traceId: context.traceId,
    parentSpanId: context.parentId,
    spanId: minted,
    sampled: context.sampled,
    traceparent: formatTraceparent({
      traceId: context.traceId,
      spanId: minted,
      sampled: context.sampled,
    }),
    ...(context.tracestate !== undefined ? { tracestate: context.tracestate } : {}),
    ...(context.tracestateTruncated ? { tracestateTruncated: true } : {}),
  };
}

/**
 * The `_meta` a traced call stamps on its result and its progress /
 * log notifications: the child `traceparent`, the propagated
 * `tracestate`, and a named truncation flag when the caller's
 * tracestate had to be shortened to fit.
 */
export function traceMeta(child: ChildTraceContext): Record<string, unknown> {
  return {
    traceparent: child.traceparent,
    ...(child.tracestate !== undefined ? { tracestate: child.tracestate } : {}),
    ...(child.tracestateTruncated ? { tracestateTruncated: true } : {}),
  };
}
