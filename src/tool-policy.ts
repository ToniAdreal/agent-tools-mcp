/**
 * MCP tool annotations and the client-side policy gate that consumes
 * them.
 *
 * A server may attach `annotations` to each tool in `tools/list`:
 * `readOnlyHint` (the tool does not modify its environment),
 * `destructiveHint` (it may make destructive updates),
 * `idempotentHint` (repeating the call with the same arguments has
 * no additional effect), `openWorldHint` (it interacts with an open
 * world of external entities), plus an optional human `title`.
 *
 * Annotations are a server's self-declaration, i.e. untrusted input
 * from the client's point of view. This module therefore treats
 * missing hints as the least-trusted reading the MCP specification
 * prescribes as defaults — not read-only, destructive,
 * non-idempotent, open-world — never as "probably safe". A tool
 * that declares nothing always needs approval (or is denied by a
 * read-only-only policy); only an explicit `readOnlyHint: true`
 * earns an automatic allow, and even that is overridden when the
 * same declaration also claims to be destructive, because a
 * contradictory declaration cannot be trusted either way.
 *
 * Unknown annotation fields are preserved verbatim (forward
 * compatibility: a newer server may send hints this client does not
 * understand yet, and dropping them would lose information), but
 * the known fields are type-checked fail-closed — a
 * `readOnlyHint: "yes"` is rejected by name rather than coerced.
 *
 * The policy gate is a decision layer, not an execution sandbox:
 * it decides whether a call may proceed, needs a human approval
 * callback, or is denied, based on declared hints. It cannot
 * verify that a tool actually behaves as declared; isolation of
 * the tool process itself remains the embedder's job.
 */

export interface ToolAnnotations {
  /** Human-readable title for display in approval prompts. */
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  /** Unknown fields from newer servers, preserved verbatim. */
  [key: string]: unknown;
}

/** Annotations with every hint resolved to a concrete boolean. */
export interface ResolvedToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
  /** True when the server sent an annotations object at all. */
  declared: boolean;
  /**
   * True when the declaration contradicts itself
   * (`readOnlyHint` and `destructiveHint` both explicitly true).
   */
  contradictory: boolean;
}

export class ToolAnnotationError extends Error {
  readonly code = "INVALID_TOOL_ANNOTATIONS";
  constructor(message: string) {
    super(message);
    this.name = "ToolAnnotationError";
  }
}

const HINT_FIELDS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

/** Maximum length of an annotation `title`. */
export const TOOL_ANNOTATION_TITLE_MAX_LENGTH = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  try {
    return structuredClone(value);
  } catch {
    // A non-cloneable unknown field (function, class instance) can
    // never have arrived over JSON-RPC; keep the reference rather
    // than failing registration over a field we only pass through.
    return value;
  }
}

/**
 * Validate an annotations object fail-closed and return a copy the
 * caller cannot mutate afterwards. Known hint fields must be
 * booleans and `title` a non-empty bounded string; anything else
 * is preserved verbatim for forward compatibility. `undefined`
 * (no annotations declared) passes through as `undefined`.
 */
export function validateToolAnnotations(
  annotations: unknown,
  toolName = "<unknown>",
): ToolAnnotations | undefined {
  if (annotations === undefined) return undefined;
  if (!isRecord(annotations)) {
    throw new ToolAnnotationError(
      `tool ${toolName} annotations must be an object, got ${
        Array.isArray(annotations) ? "array" : typeof annotations
      }`,
    );
  }
  const copy: ToolAnnotations = {};
  for (const [key, value] of Object.entries(annotations)) {
    if ((HINT_FIELDS as readonly string[]).includes(key)) {
      if (typeof value !== "boolean") {
        throw new ToolAnnotationError(
          `tool ${toolName} annotations.${key} must be a boolean, got ${typeof value}`,
        );
      }
      copy[key] = value;
    } else if (key === "title") {
      if (
        typeof value !== "string" ||
        value.trim() === "" ||
        value.length > TOOL_ANNOTATION_TITLE_MAX_LENGTH
      ) {
        throw new ToolAnnotationError(
          `tool ${toolName} annotations.title must be a non-empty string of at most ${TOOL_ANNOTATION_TITLE_MAX_LENGTH} characters`,
        );
      }
      copy.title = value;
    } else {
      copy[key] = cloneValue(value);
    }
  }
  return copy;
}

/**
 * Resolve declared hints to concrete booleans using the MCP
 * specification defaults for absent fields: `readOnlyHint: false`,
 * `destructiveHint: true`, `idempotentHint: false`,
 * `openWorldHint: true`. Missing annotations therefore resolve to
 * the least-trusted reading, never to a safe one.
 */
export function resolveToolAnnotations(
  annotations: ToolAnnotations | undefined,
  toolName = "<unknown>",
): ResolvedToolAnnotations {
  const valid = validateToolAnnotations(annotations, toolName);
  return {
    ...(valid?.title !== undefined ? { title: valid.title } : {}),
    readOnlyHint: valid?.readOnlyHint ?? false,
    destructiveHint: valid?.destructiveHint ?? true,
    idempotentHint: valid?.idempotentHint ?? false,
    openWorldHint: valid?.openWorldHint ?? true,
    declared: valid !== undefined,
    contradictory: valid?.readOnlyHint === true && valid?.destructiveHint === true,
  };
}

/** The slice of a `tools/list` entry the policy gate reads. */
export interface AnnotatedTool {
  name: string;
  annotations?: ToolAnnotations;
}

export interface ToolPolicyOptions {
  /** Deny every tool that is not explicitly read-only. Default false. */
  readOnlyOnly?: boolean;
  /** Deny destructive tools outright instead of asking. Default false. */
  denyDestructive?: boolean;
  /** Deny open-world tools outright instead of asking. Default false. */
  denyOpenWorld?: boolean;
  /**
   * Require approval for open-world tools even when read-only
   * (e.g. a web fetch). Default false: read-only auto-approves.
   */
  requireApprovalForOpenWorld?: boolean;
  /** Tool names denied regardless of their declared hints. */
  deniedTools?: readonly string[];
}

export type ToolPolicyDecisionKind = "allow" | "require-approval" | "deny";

export interface ToolPolicyDecision {
  tool: string;
  decision: ToolPolicyDecisionKind;
  /** Stable machine-readable reason codes, most significant first. */
  reasons: string[];
  resolved: ResolvedToolAnnotations;
}

/**
 * Decide whether one tool call may proceed under a client policy.
 *
 * Order is fail-closed: an explicit deny list and the hard deny
 * switches win over everything; a contradictory declaration needs
 * a human; only an explicit, non-contradictory `readOnlyHint`
 * auto-allows; every other tool (destructive, merely writing, or
 * declaring nothing at all) requires approval.
 */
export function evaluateToolPolicy(
  tool: AnnotatedTool,
  options: ToolPolicyOptions = {},
): ToolPolicyDecision {
  if (!isRecord(tool) || typeof tool.name !== "string" || tool.name === "") {
    throw new ToolAnnotationError("tool policy evaluation requires a tool with a non-empty name");
  }
  const resolved = resolveToolAnnotations(tool.annotations, tool.name);
  const decide = (decision: ToolPolicyDecisionKind, reasons: string[]): ToolPolicyDecision => ({
    tool: tool.name,
    decision,
    reasons,
    resolved,
  });

  if (options.deniedTools?.includes(tool.name)) {
    return decide("deny", ["tool_denied_by_policy"]);
  }
  if (options.readOnlyOnly === true && !resolved.readOnlyHint) {
    return decide("deny", [
      resolved.declared ? "not_read_only" : "annotations_missing_not_read_only",
    ]);
  }
  // A read-only tool cannot be destructive in effect; the deny
  // switch targets tools that may actually destroy something.
  if (options.denyDestructive === true && resolved.destructiveHint && !resolved.readOnlyHint) {
    return decide("deny", [
      resolved.declared ? "destructive_tool_denied" : "annotations_missing_assumed_destructive",
    ]);
  }
  if (options.denyOpenWorld === true && resolved.openWorldHint) {
    return decide("deny", [
      resolved.declared ? "open_world_tool_denied" : "annotations_missing_assumed_open_world",
    ]);
  }
  if (resolved.contradictory) {
    return decide("require-approval", ["contradictory_annotations"]);
  }
  if (resolved.readOnlyHint) {
    if (options.requireApprovalForOpenWorld === true && resolved.openWorldHint) {
      return decide("require-approval", ["read_only_but_open_world"]);
    }
    return decide("allow", ["read_only"]);
  }
  const reasons: string[] = [];
  if (!resolved.declared) reasons.push("annotations_missing_untrusted");
  if (resolved.destructiveHint) reasons.push("destructive");
  else reasons.push("writes_state");
  if (resolved.openWorldHint) reasons.push("open_world");
  if (!resolved.idempotentHint) reasons.push("non_idempotent");
  return decide("require-approval", reasons);
}

export interface ToolApprovalRequest {
  tool: string;
  reasons: string[];
  resolved: ResolvedToolAnnotations;
}

export type ToolApprovalCallback = (
  request: ToolApprovalRequest,
) => boolean | Promise<boolean>;

export interface ToolAuthorization extends ToolPolicyDecision {
  /** True only when the call may actually proceed. */
  allowed: boolean;
  /** Whether a human approval callback was consulted. */
  approvalConsulted: boolean;
}

/**
 * Run the policy gate and, when it requires approval, consult the
 * approval callback. Fail-closed throughout: a required approval
 * with no callback wired is a refusal, a callback returning false
 * is a refusal, and a callback that throws propagates (the call
 * does not proceed on an approval path that errored).
 */
export async function authorizeToolCall(
  tool: AnnotatedTool,
  options: ToolPolicyOptions = {},
  approve?: ToolApprovalCallback,
): Promise<ToolAuthorization> {
  const decision = evaluateToolPolicy(tool, options);
  if (decision.decision === "allow") {
    return { ...decision, allowed: true, approvalConsulted: false };
  }
  if (decision.decision === "deny") {
    return { ...decision, allowed: false, approvalConsulted: false };
  }
  if (approve === undefined) {
    return {
      ...decision,
      reasons: [...decision.reasons, "approval_callback_missing"],
      allowed: false,
      approvalConsulted: false,
    };
  }
  const approved = await approve({
    tool: decision.tool,
    reasons: [...decision.reasons],
    resolved: decision.resolved,
  });
  return {
    ...decision,
    reasons: [...decision.reasons, approved ? "approved_by_callback" : "rejected_by_callback"],
    allowed: approved,
    approvalConsulted: true,
  };
}

export type ToolAnnotationDriftKind =
  | "capability_upgrade"
  | "capability_downgrade"
  | "annotation_changed"
  | "tool_added"
  | "tool_removed";

export interface ToolAnnotationDrift {
  tool: string;
  kind: ToolAnnotationDriftKind;
  /** Stable change codes, e.g. `readOnlyHint:true->false`. */
  changes: string[];
  /**
   * True when a client that approved the previous manifest must
   * re-approve before trusting the new one.
   */
  requiresReapproval: boolean;
}

function effectiveDestructive(resolved: ResolvedToolAnnotations): boolean {
  return resolved.destructiveHint && !resolved.readOnlyHint;
}

/**
 * Compare two `tools/list` manifests by their annotations — the
 * drift check a client runs when a server reconnects or announces
 * `notifications/tools/list_changed`. A tool that was read-only
 * and now writes, gains destructive or open-world reach, loses
 * idempotence, or drops its annotations entirely is a capability
 * upgrade and requires re-approval; safer-only changes are a
 * downgrade; a title-only change is cosmetic. Mixed safer and
 * riskier changes resolve to upgrade (fail-closed). New tools
 * require re-approval unless explicitly read-only and closed
 * world; removed tools never do.
 */
export function compareToolAnnotations(
  previous: readonly AnnotatedTool[],
  current: readonly AnnotatedTool[],
): ToolAnnotationDrift[] {
  const before = new Map(previous.map((t) => [t.name, t]));
  const after = new Map(current.map((t) => [t.name, t]));
  const drift: ToolAnnotationDrift[] = [];

  for (const tool of current) {
    const prior = before.get(tool.name);
    const resolved = resolveToolAnnotations(tool.annotations, tool.name);
    if (prior === undefined) {
      drift.push({
        tool: tool.name,
        kind: "tool_added",
        changes: ["tool_added"],
        requiresReapproval: !(resolved.readOnlyHint && !resolved.openWorldHint && !resolved.contradictory),
      });
      continue;
    }
    const priorResolved = resolveToolAnnotations(prior.annotations, prior.name);
    const changes: string[] = [];
    let upgrade = false;
    let downgrade = false;
    const track = (field: string, from: boolean, to: boolean, riskierWhen: boolean) => {
      if (from === to) return;
      changes.push(`${field}:${String(from)}->${String(to)}`);
      if (to === riskierWhen) upgrade = true;
      else downgrade = true;
    };
    track("readOnlyHint", priorResolved.readOnlyHint, resolved.readOnlyHint, false);
    track(
      "destructiveHint",
      effectiveDestructive(priorResolved),
      effectiveDestructive(resolved),
      true,
    );
    track("idempotentHint", priorResolved.idempotentHint, resolved.idempotentHint, false);
    track("openWorldHint", priorResolved.openWorldHint, resolved.openWorldHint, true);
    if (priorResolved.declared && !resolved.declared) {
      changes.push("annotations_removed");
      upgrade = true;
    }
    if (resolved.contradictory && !priorResolved.contradictory) {
      changes.push("annotations_became_contradictory");
      upgrade = true;
    }
    if (priorResolved.title !== resolved.title) {
      changes.push("title_changed");
    }
    if (changes.length === 0) continue;
    drift.push({
      tool: tool.name,
      kind: upgrade
        ? "capability_upgrade"
        : downgrade
          ? "capability_downgrade"
          : "annotation_changed",
      changes,
      requiresReapproval: upgrade,
    });
  }
  for (const tool of previous) {
    if (!after.has(tool.name)) {
      drift.push({
        tool: tool.name,
        kind: "tool_removed",
        changes: ["tool_removed"],
        requiresReapproval: false,
      });
    }
  }
  return drift;
}
