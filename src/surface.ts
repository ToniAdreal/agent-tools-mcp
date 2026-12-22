/**
 * MCP Resources and Prompts surface: URI-addressed read-only context and
 * templated prompt workflows alongside the tool surface.
 *
 * Resources expose the same engine views the tools return, addressed by
 * URI so an agent can pull context without a tool call:
 * - `task://<taskId>` — the task record (same payload as `task.get`).
 * - `settlement://<taskId>` — the settlement status (same payload as
 *   `settlement.status`).
 * - `audit://recent` / `audit://recent/<limit>` — recent audit records
 *   (fingerprints and argument hashes only, never keys or values).
 *
 * URI parsing is fail-closed: the scheme must be on the allowlist, ids
 * are a single `[A-Za-z0-9_-]` segment, and percent-encoding, query or
 * fragment markers, backslashes, whitespace, and `..` traversal forms
 * are all rejected before any lookup happens. Escrow quotes stay
 * tool-only: a quote is a stateless computation, not an addressable
 * record, so there is deliberately no `escrow://` resource.
 *
 * Prompts are two parameterized templates rendered by pure functions
 * from engine state, so the rendered text cannot drift from the data
 * the tools report. Prompt argument values are inserted verbatim;
 * the caller owns their content.
 */

import { allowedEventsForState, type SettlementStatus, type Task } from "./engine.js";

export const RESOURCE_MIME_TYPE = "application/json";

/** Default number of audit records `audit://recent` returns. */
export const AUDIT_RECENT_DEFAULT_LIMIT = 50;
/** Hard cap for `audit://recent/<limit>`. */
export const AUDIT_RECENT_MAX_LIMIT = 1000;
/** Maximum length of a single prompt argument value. */
export const PROMPT_ARGUMENT_MAX_LENGTH = 1000;

export interface ResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface ResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
}

export const RESOURCE_TEMPLATES: ResourceTemplateDefinition[] = [
  {
    uriTemplate: "task://{taskId}",
    name: "Task record",
    description: "Lifecycle record for one task, including its history. Same payload as task.get.",
    mimeType: RESOURCE_MIME_TYPE,
  },
  {
    uriTemplate: "settlement://{taskId}",
    name: "Settlement status",
    description: "Settlement state derived from one task. Same payload as settlement.status.",
    mimeType: RESOURCE_MIME_TYPE,
  },
  {
    uriTemplate: "audit://recent/{limit}",
    name: "Recent audit entries",
    description: "Most recent audit records (key fingerprints and argument hashes only).",
    mimeType: RESOURCE_MIME_TYPE,
  },
];

/** Concrete resources for the tasks that exist right now, plus the audit view. */
export function listResources(tasks: Task[]): ResourceDefinition[] {
  const resources: ResourceDefinition[] = [];
  for (const task of tasks) {
    resources.push({
      uri: `task://${task.id}`,
      name: `Task ${task.id}`,
      description: `Task lifecycle record, state ${task.state}.`,
      mimeType: RESOURCE_MIME_TYPE,
    });
  }
  for (const task of tasks) {
    resources.push({
      uri: `settlement://${task.id}`,
      name: `Settlement ${task.id}`,
      description: `Settlement status for task ${task.id}, state ${task.state}.`,
      mimeType: RESOURCE_MIME_TYPE,
    });
  }
  resources.push({
    uri: "audit://recent",
    name: "Recent audit entries",
    description: `Most recent audit records (default ${AUDIT_RECENT_DEFAULT_LIMIT}).`,
    mimeType: RESOURCE_MIME_TYPE,
  });
  return resources;
}

export type ParsedResourceUri =
  | { kind: "task"; taskId: string }
  | { kind: "settlement"; taskId: string }
  | { kind: "audit-recent"; limit: number };

export class ResourceUriError extends Error {
  readonly code = "INVALID_RESOURCE_URI";
  constructor(message: string) {
    super(message);
    this.name = "ResourceUriError";
  }
}

const RESOURCE_SCHEMES = ["task", "settlement", "audit"] as const;
const ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Parse a resource URI, fail-closed. Anything outside the three
 * allowlisted shapes — unknown scheme, traversal (`..`, encoded or
 * plain), extra path segments, percent-encoding, query/fragment,
 * backslashes, whitespace — throws `ResourceUriError` before lookup.
 */
export function parseResourceUri(uri: string): ParsedResourceUri {
  if (uri === "" || uri.trim() !== uri) {
    throw new ResourceUriError("resource uri must be a non-empty string without surrounding whitespace");
  }
  if (/[\s\\?#%]/.test(uri) || uri.includes("..")) {
    throw new ResourceUriError(`invalid resource uri: ${uri}`);
  }
  const match = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/.exec(uri);
  if (match === null) {
    throw new ResourceUriError(`invalid resource uri: ${uri}`);
  }
  const scheme = match[1] as string;
  const rest = match[2] as string;
  if (!(RESOURCE_SCHEMES as readonly string[]).includes(scheme)) {
    throw new ResourceUriError(`unsupported resource scheme: ${scheme}`);
  }
  if (scheme === "task" || scheme === "settlement") {
    if (!ID_SEGMENT.test(rest)) {
      throw new ResourceUriError(`invalid ${scheme} resource uri: ${uri}`);
    }
    return scheme === "task" ? { kind: "task", taskId: rest } : { kind: "settlement", taskId: rest };
  }
  const auditMatch = /^recent(?:\/([0-9]+))?$/.exec(rest);
  if (auditMatch === null) {
    throw new ResourceUriError(`invalid audit resource uri: ${uri}`);
  }
  if (auditMatch[1] === undefined) {
    return { kind: "audit-recent", limit: AUDIT_RECENT_DEFAULT_LIMIT };
  }
  const limit = Number(auditMatch[1]);
  if (String(limit) !== auditMatch[1] || limit < 1 || limit > AUDIT_RECENT_MAX_LIMIT) {
    throw new ResourceUriError(
      `audit limit must be an integer between 1 and ${AUDIT_RECENT_MAX_LIMIT}: ${uri}`,
    );
  }
  return { kind: "audit-recent", limit };
}

export interface PromptArgumentDefinition {
  name: string;
  description: string;
  required: boolean;
}

export interface PromptDefinition {
  name: string;
  description: string;
  arguments: PromptArgumentDefinition[];
}

export const PROMPTS: PromptDefinition[] = [
  {
    name: "dispute-brief",
    description: "Brief an agent on a task dispute: facts from the record, evidence to request, next step.",
    arguments: [
      { name: "taskId", description: "Task under dispute, e.g. task-1.", required: true },
      { name: "focus", description: "Optional dispute focus, e.g. late delivery.", required: false },
    ],
  },
  {
    name: "task-acceptance-checklist",
    description: "Acceptance checklist for reviewing a task before payment is released.",
    arguments: [
      { name: "taskId", description: "Task to review, e.g. task-1.", required: true },
      { name: "reviewer", description: "Optional reviewer name recorded on the checklist.", required: false },
    ],
  },
];

export function findPrompt(name: string): PromptDefinition | undefined {
  return PROMPTS.find((p) => p.name === name);
}

export class PromptArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PromptArgumentError";
  }
}

/**
 * Validate prompt arguments against the definition: unknown arguments
 * are rejected, required arguments must be present, every value must
 * be a non-empty string within the length cap. Returns the validated
 * string map (absent optional arguments stay absent).
 */
export function validatePromptArguments(
  definition: PromptDefinition,
  args: Record<string, unknown>,
): Record<string, string> {
  const allowed = definition.arguments.map((a) => a.name);
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new PromptArgumentError(`unknown argument: ${key}`);
    }
  }
  const validated: Record<string, string> = {};
  for (const argument of definition.arguments) {
    const value = args[argument.name];
    if (value === undefined) {
      if (argument.required) {
        throw new PromptArgumentError(`missing required argument: ${argument.name}`);
      }
      continue;
    }
    if (typeof value !== "string" || value === "") {
      throw new PromptArgumentError(`argument ${argument.name} must be a non-empty string`);
    }
    if (value.length > PROMPT_ARGUMENT_MAX_LENGTH) {
      throw new PromptArgumentError(
        `argument ${argument.name} exceeds ${PROMPT_ARGUMENT_MAX_LENGTH} characters`,
      );
    }
    validated[argument.name] = value;
  }
  return validated;
}

function nextEventsLine(task: Task): string {
  const events = allowedEventsForState(task.state);
  return events.length === 0 ? "none (terminal state)" : events.join(", ");
}

/** Render the dispute brief for one task. Pure and deterministic. */
export function renderDisputeBrief(
  task: Task,
  settlement: SettlementStatus,
  args: Record<string, string>,
): string {
  const lines = [
    `Dispute brief for task ${task.id}`,
    `Title: ${task.title}`,
    `State: ${task.state}`,
    `Amount: ${task.amountCents} ${task.currency} cents`,
    `Settlement: ${settlement.settlement}`,
    `History entries: ${task.history.length}`,
    `Next allowed events: ${nextEventsLine(task)}`,
  ];
  if (args.focus !== undefined) {
    lines.push(`Focus: ${args.focus}`);
  }
  lines.push(
    "Summarize the dispute, identify the evidence each side must provide, and recommend the next step. Do not assume facts that are not listed above.",
  );
  return lines.join("\n");
}

/** Render the acceptance checklist for one task. Pure and deterministic. */
export function renderAcceptanceChecklist(
  task: Task,
  settlement: SettlementStatus,
  args: Record<string, string>,
): string {
  return [
    `Acceptance checklist for task ${task.id}`,
    `Title: ${task.title}`,
    `Reviewer: ${args.reviewer ?? "unassigned"}`,
    `State: ${task.state}`,
    `Amount: ${task.amountCents} ${task.currency} cents`,
    `Settlement: ${settlement.settlement}`,
    "- Confirm the delivered work matches the task title and scope.",
    `- Confirm the amount matches ${task.amountCents} ${task.currency} cents.`,
    "- Record the review outcome before any payment is released.",
    `Next allowed events: ${nextEventsLine(task)}`,
  ].join("\n");
}

/** Render a prompt by name from engine state. Throws on unknown name. */
export function renderPrompt(
  name: string,
  task: Task,
  settlement: SettlementStatus,
  args: Record<string, string>,
): string {
  switch (name) {
    case "dispute-brief":
      return renderDisputeBrief(task, settlement, args);
    case "task-acceptance-checklist":
      return renderAcceptanceChecklist(task, settlement, args);
    default:
      throw new PromptArgumentError(`unknown prompt: ${name}`);
  }
}

/**
 * Argument completion (`completion/complete`) candidate sets.
 *
 * Prompt arguments complete from a declared candidate set per
 * argument: `taskId` completes from the ids of tasks that exist right
 * now, `focus` from the dispute-focus vocabulary below, and
 * `reviewer` deliberately has no candidate set (free-form name), so
 * it completes to an empty list rather than invented names.
 * Resource template variables complete from the segments of the
 * concrete resources that exist right now: `task://{taskId}` and
 * `settlement://{taskId}` yield existing task ids, while
 * `audit://recent/{limit}` yields nothing because the only concrete
 * audit resource (`audit://recent`) carries no limit segment.
 */

/** Dispute-focus vocabulary offered when completing `dispute-brief`'s `focus`. */
export const DISPUTE_FOCUS_COMPLETIONS: readonly string[] = [
  "late delivery",
  "missing evidence",
  "partial delivery",
  "payment dispute",
  "quality issue",
];

/**
 * Candidates for one prompt argument, or undefined when the prompt or
 * argument does not exist. A known argument with no candidate set
 * returns an empty array.
 */
export function promptArgumentCandidates(
  promptName: string,
  argumentName: string,
  tasks: Task[],
): string[] | undefined {
  const definition = findPrompt(promptName);
  if (definition === undefined) return undefined;
  if (!definition.arguments.some((a) => a.name === argumentName)) return undefined;
  if (argumentName === "taskId") return tasks.map((t) => t.id);
  if (promptName === "dispute-brief" && argumentName === "focus") {
    return [...DISPUTE_FOCUS_COMPLETIONS];
  }
  return [];
}

/** The `{variable}` names declared by a resource URI template, in order. */
export function templateVariables(uriTemplate: string): string[] {
  return [...uriTemplate.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map((m) => m[1] as string);
}

/**
 * Candidates for one resource template variable, derived from the
 * concrete resources that exist right now: for each listed resource
 * whose URI matches the template shape, the segment bound to the
 * variable. Returns undefined when the template is unknown or does
 * not declare the variable.
 */
export function resourceTemplateCandidates(
  uriTemplate: string,
  variableName: string,
  tasks: Task[],
): string[] | undefined {
  const template = RESOURCE_TEMPLATES.find((t) => t.uriTemplate === uriTemplate);
  if (template === undefined) return undefined;
  const variables = templateVariables(uriTemplate);
  const variableIndex = variables.indexOf(variableName);
  if (variableIndex === -1) return undefined;
  const pattern = new RegExp(
    `^${uriTemplate
      .split(/\{[A-Za-z][A-Za-z0-9_]*\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("([^/]+)")}$`,
  );
  const candidates: string[] = [];
  for (const resource of listResources(tasks)) {
    const match = pattern.exec(resource.uri);
    const segment = match?.[variableIndex + 1];
    if (segment !== undefined && !candidates.includes(segment)) candidates.push(segment);
  }
  return candidates;
}
