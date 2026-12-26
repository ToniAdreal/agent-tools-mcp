/**
 * Client-capability negotiation for the three MCP client features
 * this server initiates: elicitation (`elicitation/create`, asking
 * the user for structured input mid-tool-call), roots (`roots/list`,
 * the workspace directories file tools are scoped to), and sampling
 * (`sampling/createMessage`, asking the client's model to generate a
 * message).
 *
 * Everything here is fail-closed: a capability the client did not
 * declare in `initialize` is treated as absent, an elicitation
 * requested-schema outside the supported subset is rejected before
 * anything is sent, an accepted elicitation response is re-validated
 * against the schema the server sent (the client is not trusted to
 * have enforced it), and a file path must resolve inside a declared
 * root or it is refused.
 *
 * Supported elicitation schema subset (the flat primitive form MCP
 * elicitation uses): an object schema whose properties are `string`
 * (with optional `enum`, `minLength`, `maxLength`, `pattern`),
 * `number`/`integer` (optional `minimum`/`maximum`), or `boolean`,
 * plus a `required` list drawn from the properties. Nested objects,
 * arrays, and unknown keywords are rejected rather than ignored, so a
 * schema this module cannot fully enforce never reaches the client.
 */

import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { canonicalJson } from "./audit.js";

export class ClientCapabilityError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ClientCapabilityError";
    this.code = code;
  }
}

export interface ClientCapabilities {
  /** Client declared `elicitation` with form mode (or the legacy bare object). */
  elicitationForm: boolean;
  /** Client declared `elicitation.url`. Parsed, but this server never sends URL elicitations. */
  elicitationUrl: boolean;
  /** Client declared `roots`. */
  roots: boolean;
  /** Client declared `roots.listChanged`. */
  rootsListChanged: boolean;
  /** Client declared `sampling`. */
  sampling: boolean;
}

export const NO_CLIENT_CAPABILITIES: ClientCapabilities = {
  elicitationForm: false,
  elicitationUrl: false,
  roots: false,
  rootsListChanged: false,
  sampling: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse `params.capabilities` from an `initialize` request. Anything
 * malformed (non-object capabilities, non-object feature entries)
 * reads as "not declared" — negotiation never invents a capability.
 * A bare `elicitation: {}` is the pre-mode-split declaration and
 * counts as form support; `elicitation: { form: {} }` is explicit.
 */
export function parseClientCapabilities(params: unknown): ClientCapabilities {
  const caps = isRecord(params) && isRecord(params.capabilities) ? params.capabilities : undefined;
  if (caps === undefined) return { ...NO_CLIENT_CAPABILITIES };
  const elicitation = isRecord(caps.elicitation) ? caps.elicitation : undefined;
  const roots = isRecord(caps.roots) ? caps.roots : undefined;
  return {
    elicitationForm:
      elicitation !== undefined &&
      (isRecord(elicitation.form) ||
        (elicitation.form === undefined && elicitation.url === undefined)),
    elicitationUrl: elicitation !== undefined && isRecord(elicitation.url),
    roots: roots !== undefined,
    rootsListChanged: roots !== undefined && roots.listChanged === true,
    sampling: isRecord(caps.sampling),
  };
}

export type ElicitationPropertyType = "string" | "number" | "integer" | "boolean";

export interface ElicitationPropertySchema {
  type: ElicitationPropertyType;
  title?: string;
  description?: string;
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  default?: string | number | boolean;
}

export interface ElicitationSchema {
  type: "object";
  properties: Record<string, ElicitationPropertySchema>;
  required?: string[];
}

const PROPERTY_KEYS = new Set([
  "type",
  "title",
  "description",
  "enum",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "default",
]);

function invalidSchema(message: string): ClientCapabilityError {
  return new ClientCapabilityError("ELICITATION_INVALID_SCHEMA", message);
}

/**
 * Validate a requested schema against the supported subset. Throws
 * `ELICITATION_INVALID_SCHEMA` on anything outside it, so the server
 * only ever sends schemas it can re-validate the response against.
 */
export function validateElicitationSchema(schema: unknown): ElicitationSchema {
  if (!isRecord(schema)) throw invalidSchema("requestedSchema must be an object");
  for (const key of Object.keys(schema)) {
    if (key !== "type" && key !== "properties" && key !== "required") {
      throw invalidSchema(`unsupported requestedSchema keyword: ${key}`);
    }
  }
  if (schema.type !== "object") throw invalidSchema('requestedSchema.type must be "object"');
  if (!isRecord(schema.properties) || Object.keys(schema.properties).length === 0) {
    throw invalidSchema("requestedSchema.properties must be a non-empty object");
  }
  const properties: Record<string, ElicitationPropertySchema> = {};
  for (const [name, raw] of Object.entries(schema.properties)) {
    if (!isRecord(raw)) throw invalidSchema(`property ${name} must be an object schema`);
    for (const key of Object.keys(raw)) {
      if (!PROPERTY_KEYS.has(key)) throw invalidSchema(`property ${name}: unsupported keyword ${key}`);
    }
    const type = raw.type;
    if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
      throw invalidSchema(`property ${name}: type must be string, number, integer, or boolean`);
    }
    const prop: ElicitationPropertySchema = { type };
    if (raw.title !== undefined) {
      if (typeof raw.title !== "string") throw invalidSchema(`property ${name}: title must be a string`);
      prop.title = raw.title;
    }
    if (raw.description !== undefined) {
      if (typeof raw.description !== "string") {
        throw invalidSchema(`property ${name}: description must be a string`);
      }
      prop.description = raw.description;
    }
    if (raw.enum !== undefined) {
      if (
        type !== "string" ||
        !Array.isArray(raw.enum) ||
        raw.enum.length === 0 ||
        !raw.enum.every((v) => typeof v === "string" && v !== "") ||
        new Set(raw.enum).size !== raw.enum.length
      ) {
        throw invalidSchema(`property ${name}: enum must be a non-empty list of unique strings`);
      }
      prop.enum = [...(raw.enum as string[])];
    }
    for (const bound of ["minLength", "maxLength"] as const) {
      if (raw[bound] !== undefined) {
        if (type !== "string" || !Number.isInteger(raw[bound]) || (raw[bound] as number) < 0) {
          throw invalidSchema(`property ${name}: ${bound} must be a non-negative integer on a string`);
        }
        prop[bound] = raw[bound] as number;
      }
    }
    if (
      prop.minLength !== undefined &&
      prop.maxLength !== undefined &&
      prop.minLength > prop.maxLength
    ) {
      throw invalidSchema(`property ${name}: minLength exceeds maxLength`);
    }
    if (raw.pattern !== undefined) {
      if (type !== "string" || typeof raw.pattern !== "string") {
        throw invalidSchema(`property ${name}: pattern must be a string on a string property`);
      }
      try {
        new RegExp(raw.pattern);
      } catch {
        throw invalidSchema(`property ${name}: pattern is not a valid regular expression`);
      }
      prop.pattern = raw.pattern;
    }
    for (const bound of ["minimum", "maximum"] as const) {
      if (raw[bound] !== undefined) {
        if (
          (type !== "number" && type !== "integer") ||
          typeof raw[bound] !== "number" ||
          !Number.isFinite(raw[bound])
        ) {
          throw invalidSchema(`property ${name}: ${bound} must be a finite number on a numeric property`);
        }
        prop[bound] = raw[bound] as number;
      }
    }
    if (prop.minimum !== undefined && prop.maximum !== undefined && prop.minimum > prop.maximum) {
      throw invalidSchema(`property ${name}: minimum exceeds maximum`);
    }
    if (raw.default !== undefined) {
      const check = checkValue(name, prop, raw.default);
      if (check !== null) throw invalidSchema(`property ${name}: default ${check}`);
      prop.default = raw.default as string | number | boolean;
    }
    properties[name] = prop;
  }
  let required: string[] | undefined;
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      !schema.required.every((v) => typeof v === "string" && v in properties) ||
      new Set(schema.required).size !== schema.required.length
    ) {
      throw invalidSchema("requestedSchema.required must list declared properties, once each");
    }
    required = [...(schema.required as string[])];
  }
  return { type: "object", properties, ...(required !== undefined ? { required } : {}) };
}

/** Returns a problem description, or null when the value satisfies the property schema. */
function checkValue(name: string, prop: ElicitationPropertySchema, value: unknown): string | null {
  switch (prop.type) {
    case "string": {
      if (typeof value !== "string") return "must be a string";
      if (prop.enum !== undefined && !prop.enum.includes(value)) {
        return `must be one of: ${prop.enum.join(", ")}`;
      }
      if (prop.minLength !== undefined && value.length < prop.minLength) {
        return `must be at least ${prop.minLength} characters`;
      }
      if (prop.maxLength !== undefined && value.length > prop.maxLength) {
        return `must be at most ${prop.maxLength} characters`;
      }
      if (prop.pattern !== undefined && !new RegExp(prop.pattern).test(value)) {
        return `must match pattern ${prop.pattern}`;
      }
      return null;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "must be a finite number";
      if (prop.type === "integer" && !Number.isInteger(value)) return "must be an integer";
      if (prop.minimum !== undefined && value < prop.minimum) return `must be >= ${prop.minimum}`;
      if (prop.maximum !== undefined && value > prop.maximum) return `must be <= ${prop.maximum}`;
      return null;
    }
    case "boolean":
      return typeof value === "boolean" ? null : "must be a boolean";
  }
}

export type ElicitationAction = "accept" | "decline" | "cancel";

export interface ElicitationResult {
  action: ElicitationAction;
  /** Present only on accept; already re-validated against the requested schema. */
  content?: Record<string, string | number | boolean>;
}

/**
 * Validate a client's `elicitation/create` result. Accept content is
 * re-checked field by field against the schema that was sent
 * (required present, no undeclared fields, every constraint holds);
 * decline/cancel must not smuggle content. Throws
 * `ELICITATION_INVALID_RESPONSE` on any deviation.
 */
export function validateElicitationResult(raw: unknown, schema: ElicitationSchema): ElicitationResult {
  const invalid = (message: string): ClientCapabilityError =>
    new ClientCapabilityError("ELICITATION_INVALID_RESPONSE", message);
  if (!isRecord(raw)) throw invalid("elicitation result must be an object");
  const action = raw.action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    throw invalid(`elicitation action must be accept, decline, or cancel, got ${String(action)}`);
  }
  if (action !== "accept") {
    if (raw.content !== undefined) throw invalid(`${action} elicitation must not carry content`);
    return { action };
  }
  if (!isRecord(raw.content)) throw invalid("accepted elicitation must carry a content object");
  const content: Record<string, string | number | boolean> = {};
  for (const [name, value] of Object.entries(raw.content)) {
    const prop = schema.properties[name];
    if (prop === undefined) throw invalid(`content field ${name} was not in the requested schema`);
    const problem = checkValue(name, prop, value);
    if (problem !== null) throw invalid(`content field ${name} ${problem}`);
    content[name] = value as string | number | boolean;
  }
  for (const name of schema.required ?? []) {
    if (!(name in content)) throw invalid(`accepted elicitation is missing required field ${name}`);
  }
  return { action, content };
}

/** SHA-256 of the canonical requested schema — what the audit log records instead of user input. */
export function elicitationSchemaHash(schema: ElicitationSchema): string {
  return `sha256:${createHash("sha256").update(canonicalJson(schema), "utf8").digest("hex")}`;
}

export interface WorkspaceRoot {
  /** The `file://` URI as the client declared it. */
  uri: string;
  name?: string;
  /** Decoded absolute filesystem path of the root. */
  path: string;
}

/**
 * Validate a `roots/list` result: every root must be a `file://` URI
 * with an empty or `localhost` host and an absolute path. Anything
 * else (remote schemes, relative paths, undecodable escapes) throws
 * `ROOTS_INVALID_RESPONSE` rather than silently widening scope.
 */
export function parseRootsResult(raw: unknown): WorkspaceRoot[] {
  const invalid = (message: string): ClientCapabilityError =>
    new ClientCapabilityError("ROOTS_INVALID_RESPONSE", message);
  if (!isRecord(raw) || !Array.isArray(raw.roots)) {
    throw invalid("roots/list result must carry a roots array");
  }
  const roots: WorkspaceRoot[] = [];
  for (const entry of raw.roots) {
    if (!isRecord(entry) || typeof entry.uri !== "string" || entry.uri === "") {
      throw invalid("each root must carry a uri string");
    }
    if (entry.name !== undefined && typeof entry.name !== "string") {
      throw invalid("root name must be a string when present");
    }
    let url: URL;
    try {
      url = new URL(entry.uri);
    } catch {
      throw invalid(`root uri is not a valid URL: ${entry.uri}`);
    }
    if (url.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost")) {
      throw invalid(`root uri must be a local file:// URI: ${entry.uri}`);
    }
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      throw invalid(`root uri path is not decodable: ${entry.uri}`);
    }
    if (!isAbsolute(path)) throw invalid(`root path must be absolute: ${entry.uri}`);
    roots.push({
      uri: entry.uri,
      ...(entry.name !== undefined ? { name: entry.name as string } : {}),
      path: resolve(path),
    });
  }
  return roots;
}

/**
 * Resolve `candidate` (absolute, or relative to the first root) and
 * require the result to be a root itself or inside one. `..`
 * traversal that escapes every root throws `PATH_OUTSIDE_ROOTS`; an
 * empty root set throws `ROOTS_NOT_AVAILABLE` (no scope was ever
 * granted, so nothing is in scope). Symlink escapes are the caller's
 * second check — see `workspace.readText`, which re-checks the
 * realpath against the real roots.
 */
export function resolveWithinRoots(candidate: string, roots: readonly WorkspaceRoot[]): string {
  if (roots.length === 0) {
    throw new ClientCapabilityError(
      "ROOTS_NOT_AVAILABLE",
      "no workspace roots are available; file access is out of scope",
    );
  }
  if (typeof candidate !== "string" || candidate === "") {
    throw new ClientCapabilityError("PATH_OUTSIDE_ROOTS", "path must be a non-empty string");
  }
  const resolved = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve((roots[0] as WorkspaceRoot).path, candidate);
  for (const root of roots) {
    const rel = relative(root.path, resolved);
    if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
      return resolved;
    }
  }
  throw new ClientCapabilityError(
    "PATH_OUTSIDE_ROOTS",
    `path resolves outside every declared workspace root: ${candidate}`,
  );
}

export interface SamplingTextContent {
  type: "text";
  text: string;
}

export interface SamplingMessage {
  role: "user" | "assistant";
  content: SamplingTextContent;
}

export interface ModelPreferences {
  hints?: { name: string }[];
  costPriority?: number;
  speedPriority?: number;
  intelligencePriority?: number;
}

export interface SamplingRequest {
  messages: SamplingMessage[];
  maxTokens: number;
  systemPrompt?: string;
  includeContext?: "none" | "thisServer" | "allServers";
  temperature?: number;
  stopSequences?: string[];
  modelPreferences?: ModelPreferences;
  metadata?: Record<string, unknown>;
}

export interface SamplingResult {
  role: "assistant";
  model: string;
  stopReason?: string;
  content: SamplingTextContent[];
  /** All text blocks joined, for callers that only need the prose. */
  text: string;
}

/** Ceilings for one sampling request, enforced before anything is sent. */
export const SAMPLING_MAX_MESSAGES = 64;
export const SAMPLING_MAX_TEXT_CHARS = 32768;
export const SAMPLING_MAX_TOKENS = 100000;

const SAMPLING_REQUEST_KEYS = new Set([
  "messages",
  "maxTokens",
  "systemPrompt",
  "includeContext",
  "temperature",
  "stopSequences",
  "modelPreferences",
  "metadata",
]);

function invalidSampling(message: string): ClientCapabilityError {
  return new ClientCapabilityError("SAMPLING_INVALID_REQUEST", message);
}

function checkTextBlock(raw: unknown, label: string, code: string): SamplingTextContent {
  const invalid = (m: string): ClientCapabilityError => new ClientCapabilityError(code, m);
  if (!isRecord(raw)) throw invalid(`${label} content must be an object`);
  if (raw.type !== "text") {
    throw invalid(
      `${label} content type ${String(raw.type)} is outside the supported text-only subset`,
    );
  }
  if (typeof raw.text !== "string" || raw.text === "") {
    throw invalid(`${label} text content must be a non-empty string`);
  }
  if (raw.text.length > SAMPLING_MAX_TEXT_CHARS) {
    throw invalid(`${label} text exceeds ${SAMPLING_MAX_TEXT_CHARS} characters`);
  }
  return { type: "text", text: raw.text };
}

/**
 * Validate a `sampling/createMessage` request against the supported
 * subset: text-only messages, a bounded `maxTokens`, model
 * preferences with 0..1 priorities, and the standard context /
 * temperature / stop-sequence knobs. Anything outside it (image or
 * audio content, tool-use sampling, unknown keywords) throws
 * `SAMPLING_INVALID_REQUEST` before anything is sent, so the server
 * only ever asks for generations it can re-validate on return.
 */
export function validateSamplingRequest(raw: unknown): SamplingRequest {
  if (!isRecord(raw)) throw invalidSampling("sampling request must be an object");
  for (const key of Object.keys(raw)) {
    if (!SAMPLING_REQUEST_KEYS.has(key)) {
      throw invalidSampling(`unsupported sampling request keyword: ${key}`);
    }
  }
  if (
    !Array.isArray(raw.messages) ||
    raw.messages.length === 0 ||
    raw.messages.length > SAMPLING_MAX_MESSAGES
  ) {
    throw invalidSampling(`messages must carry 1..${SAMPLING_MAX_MESSAGES} entries`);
  }
  const messages: SamplingMessage[] = raw.messages.map((entry, i) => {
    if (!isRecord(entry)) throw invalidSampling(`message ${i} must be an object`);
    if (entry.role !== "user" && entry.role !== "assistant") {
      throw invalidSampling(`message ${i} role must be user or assistant`);
    }
    return {
      role: entry.role,
      content: checkTextBlock(entry.content, `message ${i}`, "SAMPLING_INVALID_REQUEST"),
    };
  });
  if (
    !Number.isInteger(raw.maxTokens) ||
    (raw.maxTokens as number) < 1 ||
    (raw.maxTokens as number) > SAMPLING_MAX_TOKENS
  ) {
    throw invalidSampling(`maxTokens must be an integer in 1..${SAMPLING_MAX_TOKENS}`);
  }
  const request: SamplingRequest = { messages, maxTokens: raw.maxTokens as number };
  if (raw.systemPrompt !== undefined) {
    if (
      typeof raw.systemPrompt !== "string" ||
      raw.systemPrompt === "" ||
      raw.systemPrompt.length > SAMPLING_MAX_TEXT_CHARS
    ) {
      throw invalidSampling("systemPrompt must be a non-empty bounded string");
    }
    request.systemPrompt = raw.systemPrompt;
  }
  if (raw.includeContext !== undefined) {
    if (
      raw.includeContext !== "none" &&
      raw.includeContext !== "thisServer" &&
      raw.includeContext !== "allServers"
    ) {
      throw invalidSampling("includeContext must be none, thisServer, or allServers");
    }
    request.includeContext = raw.includeContext;
  }
  if (raw.temperature !== undefined) {
    if (
      typeof raw.temperature !== "number" ||
      !Number.isFinite(raw.temperature) ||
      raw.temperature < 0 ||
      raw.temperature > 2
    ) {
      throw invalidSampling("temperature must be a finite number in 0..2");
    }
    request.temperature = raw.temperature;
  }
  if (raw.stopSequences !== undefined) {
    if (
      !Array.isArray(raw.stopSequences) ||
      raw.stopSequences.length > 16 ||
      !raw.stopSequences.every((v) => typeof v === "string" && v !== "")
    ) {
      throw invalidSampling("stopSequences must be at most 16 non-empty strings");
    }
    request.stopSequences = [...(raw.stopSequences as string[])];
  }
  if (raw.modelPreferences !== undefined) {
    if (!isRecord(raw.modelPreferences)) {
      throw invalidSampling("modelPreferences must be an object");
    }
    const prefs: ModelPreferences = {};
    for (const key of Object.keys(raw.modelPreferences)) {
      if (!["hints", "costPriority", "speedPriority", "intelligencePriority"].includes(key)) {
        throw invalidSampling(`unsupported modelPreferences keyword: ${key}`);
      }
    }
    if (raw.modelPreferences.hints !== undefined) {
      const hints = raw.modelPreferences.hints;
      if (
        !Array.isArray(hints) ||
        hints.length > 8 ||
        !hints.every((h) => isRecord(h) && typeof h.name === "string" && h.name !== "")
      ) {
        throw invalidSampling("modelPreferences.hints must be at most 8 {name} entries");
      }
      prefs.hints = hints.map((h) => ({ name: (h as { name: string }).name }));
    }
    for (const key of ["costPriority", "speedPriority", "intelligencePriority"] as const) {
      const value = raw.modelPreferences[key];
      if (value !== undefined) {
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
          throw invalidSampling(`modelPreferences.${key} must be a number in 0..1`);
        }
        prefs[key] = value;
      }
    }
    request.modelPreferences = prefs;
  }
  if (raw.metadata !== undefined) {
    if (!isRecord(raw.metadata)) throw invalidSampling("metadata must be an object");
    request.metadata = raw.metadata;
  }
  return request;
}

/**
 * Validate a client's `sampling/createMessage` result. The reply must
 * be an assistant message naming the model that produced it, with
 * text-only content (one block or an array of blocks); anything else
 * throws `SAMPLING_INVALID_RESPONSE` rather than letting unvalidated
 * model output into the caller.
 */
export function validateSamplingResult(raw: unknown): SamplingResult {
  const invalid = (message: string): ClientCapabilityError =>
    new ClientCapabilityError("SAMPLING_INVALID_RESPONSE", message);
  if (!isRecord(raw)) throw invalid("sampling result must be an object");
  if (raw.role !== "assistant") throw invalid("sampling result role must be assistant");
  if (typeof raw.model !== "string" || raw.model === "") {
    throw invalid("sampling result must name the model that produced it");
  }
  if (raw.stopReason !== undefined && typeof raw.stopReason !== "string") {
    throw invalid("sampling stopReason must be a string when present");
  }
  const blocks = Array.isArray(raw.content) ? raw.content : [raw.content];
  if (blocks.length === 0) throw invalid("sampling result content must not be empty");
  const content = blocks.map((block, i) =>
    checkTextBlock(block, `result block ${i}`, "SAMPLING_INVALID_RESPONSE"),
  );
  return {
    role: "assistant",
    model: raw.model,
    ...(raw.stopReason !== undefined ? { stopReason: raw.stopReason as string } : {}),
    content,
    text: content.map((b) => b.text).join(""),
  };
}

/** SHA-256 of the canonical sampling request — what the audit log records instead of the prompt. */
export function samplingRequestHash(request: SamplingRequest): string {
  return `sha256:${createHash("sha256").update(canonicalJson(request), "utf8").digest("hex")}`;
}
