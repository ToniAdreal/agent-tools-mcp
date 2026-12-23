/**
 * Client-capability negotiation for the two MCP client features this
 * server initiates: elicitation (`elicitation/create`, asking the user
 * for structured input mid-tool-call) and roots (`roots/list`, the
 * workspace directories file tools are scoped to).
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
}

export const NO_CLIENT_CAPABILITIES: ClientCapabilities = {
  elicitationForm: false,
  elicitationUrl: false,
  roots: false,
  rootsListChanged: false,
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
