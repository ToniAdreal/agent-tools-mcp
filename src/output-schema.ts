/**
 * Tool `outputSchema` support: a zero-dependency JSON Schema subset
 * validator for `structuredContent`.
 *
 * MCP tools may declare an `outputSchema` (a JSON Schema object with
 * `type: "object"`) describing the `structuredContent` a successful
 * call returns, so a client can validate the payload instead of
 * trusting prose. This module is the enforcement half of that
 * contract: the schema itself is validated fail-closed at
 * registration time, and every successful payload is checked against
 * it before it reaches the wire. A payload that drifts from the
 * declared shape (a renamed field, a float where integer cents were
 * promised, an extra field under `additionalProperties: false`)
 * becomes a named `OUTPUT_SCHEMA_VIOLATION` tool error instead of
 * silently breaking the client downstream.
 *
 * Supported subset (anything else is rejected at schema-validation
 * time rather than silently ignored, so a schema never claims a
 * constraint this validator does not enforce):
 * - `type`: one of string/number/integer/boolean/object/array/null,
 *   or an array of those
 * - `enum`, `const` (deep equality)
 * - object: `properties`, `required`, `additionalProperties`
 *   (boolean or a schema applied to undeclared properties)
 * - array: `items` (one schema for every element), `minItems`,
 *   `maxItems`
 * - number: `minimum`, `maximum`, `exclusiveMinimum`,
 *   `exclusiveMaximum` (numeric form)
 * - string: `minLength`, `maxLength`, `pattern`
 * - composition: `allOf`, `anyOf`, `oneOf` (non-empty schema arrays)
 * - annotations that carry no constraint: `title`, `description`
 *
 * Violations report a JSON-pointer-style path (`$.history[0].seq`),
 * the rule that failed, and the expected/actual *types* — never the
 * offending value, which may carry secrets or user input. The list
 * is capped so a pathological payload cannot flood the response.
 * Cyclic or absurdly deep payloads fail closed instead of recursing
 * forever.
 */

/** Hard cap on violations one validation reports. */
export const OUTPUT_SCHEMA_MAX_VIOLATIONS = 20;

/** Hard cap on schema nesting depth accepted at registration. */
export const OUTPUT_SCHEMA_MAX_DEPTH = 32;

/** Hard cap on total schema nodes accepted at registration. */
export const OUTPUT_SCHEMA_MAX_NODES = 512;

/** Hard cap on payload nesting depth checked during validation. */
export const OUTPUT_VALUE_MAX_DEPTH = 64;

const JSON_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;
type JsonType = (typeof JSON_TYPES)[number];

const SUPPORTED_KEYWORDS = new Set([
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "allOf",
  "anyOf",
  "oneOf",
  "title",
  "description",
]);

export type OutputSchema = Record<string, unknown>;

export interface OutputSchemaViolation {
  /** JSON-pointer-style path into the payload, e.g. `$.history[0].seq`. */
  path: string;
  /** The schema rule that failed, e.g. `type`, `required`, `additionalProperties`. */
  rule: string;
  /** What the schema expected, in words (never a payload value). */
  expected: string;
  /** The JSON type actually present, or `missing`. */
  actual: string;
}

export interface OutputValidationResult {
  valid: boolean;
  violations: OutputSchemaViolation[];
  /** True when more violations existed than the cap allows reporting. */
  truncated: boolean;
}

/** Thrown when an `outputSchema` declaration itself is malformed. */
export class OutputSchemaError extends Error {
  readonly code = "OUTPUT_SCHEMA_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "OutputSchemaError";
  }
}

/**
 * Thrown (as a coded tool error) when a successful payload does not
 * conform to the tool's declared `outputSchema`. Carries the capped
 * violation list; the payload itself is never attached.
 */
export class OutputSchemaViolationError extends Error {
  readonly code = "OUTPUT_SCHEMA_VIOLATION";
  readonly violations: OutputSchemaViolation[];
  readonly truncated: boolean;
  constructor(toolName: string, result: OutputValidationResult) {
    const first = result.violations[0];
    super(
      `tool ${toolName} returned structuredContent that violates its outputSchema` +
        (first ? `: ${first.path} failed ${first.rule} (expected ${first.expected}, got ${first.actual})` : "") +
        (result.violations.length > 1 ? ` and ${result.violations.length - 1} more` : "") +
        (result.truncated ? " (violation list truncated)" : ""),
    );
    this.name = "OutputSchemaViolationError";
    this.violations = result.violations;
    this.truncated = result.truncated;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => deepEqual(item, b[i]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    return (
      aKeys.length === Object.keys(b).length &&
      aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

/**
 * Validate an `outputSchema` declaration itself. Throws
 * `OutputSchemaError` naming the first problem; returns a deep copy
 * (via JSON round-trip, so functions/cycles in the declaration fail
 * here) that the server can store without the caller mutating it
 * later to weaken enforcement.
 */
export function validateOutputSchema(schema: unknown, toolName: string): OutputSchema {
  if (!isRecord(schema)) {
    throw new OutputSchemaError(`tool ${toolName} outputSchema must be an object`);
  }
  if (schema.type !== "object") {
    throw new OutputSchemaError(
      `tool ${toolName} outputSchema must declare type "object" (structuredContent is an object)`,
    );
  }
  let copy: OutputSchema;
  try {
    copy = JSON.parse(JSON.stringify(schema)) as OutputSchema;
  } catch {
    throw new OutputSchemaError(`tool ${toolName} outputSchema must be JSON-serializable`);
  }
  const budget = { nodes: 0 };
  checkSchemaNode(copy, "$", 0, budget, toolName);
  return copy;
}

function schemaError(toolName: string, path: string, message: string): OutputSchemaError {
  return new OutputSchemaError(`tool ${toolName} outputSchema ${path}: ${message}`);
}

function checkSchemaNode(
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  budget: { nodes: number },
  toolName: string,
): void {
  budget.nodes += 1;
  if (budget.nodes > OUTPUT_SCHEMA_MAX_NODES) {
    throw schemaError(toolName, path, `schema exceeds ${OUTPUT_SCHEMA_MAX_NODES} nodes`);
  }
  if (depth > OUTPUT_SCHEMA_MAX_DEPTH) {
    throw schemaError(toolName, path, `schema nesting exceeds depth ${OUTPUT_SCHEMA_MAX_DEPTH}`);
  }
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword)) {
      throw schemaError(
        toolName,
        path,
        `unsupported keyword "${keyword}" (refusing to advertise a constraint that is not enforced)`,
      );
    }
  }
  if (schema.title !== undefined && typeof schema.title !== "string") {
    throw schemaError(toolName, path, "title must be a string");
  }
  if (schema.description !== undefined && typeof schema.description !== "string") {
    throw schemaError(toolName, path, "description must be a string");
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (
      types.length === 0 ||
      types.some((t) => typeof t !== "string" || !(JSON_TYPES as readonly string[]).includes(t)) ||
      new Set(types).size !== types.length
    ) {
      throw schemaError(toolName, path, `type must be one of ${JSON_TYPES.join("/")} or an array of them`);
    }
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw schemaError(toolName, path, "enum must be a non-empty array");
  }
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) {
      throw schemaError(toolName, path, "properties must be an object of schemas");
    }
    for (const [name, sub] of Object.entries(schema.properties)) {
      if (!isRecord(sub)) throw schemaError(toolName, `${path}.properties.${name}`, "must be a schema object");
      checkSchemaNode(sub, `${path}.properties.${name}`, depth + 1, budget, toolName);
    }
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((r) => typeof r !== "string" || r === "") ||
      new Set(schema.required).size !== schema.required.length
    ) {
      throw schemaError(toolName, path, "required must be an array of unique non-empty strings");
    }
  }
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties !== "boolean") {
      if (!isRecord(schema.additionalProperties)) {
        throw schemaError(toolName, path, "additionalProperties must be a boolean or a schema object");
      }
      checkSchemaNode(schema.additionalProperties, `${path}.additionalProperties`, depth + 1, budget, toolName);
    }
  }
  if (schema.items !== undefined) {
    if (!isRecord(schema.items)) throw schemaError(toolName, path, "items must be a schema object");
    checkSchemaNode(schema.items, `${path}.items`, depth + 1, budget, toolName);
  }
  for (const keyword of ["minItems", "maxItems", "minLength", "maxLength"] as const) {
    const v = schema[keyword];
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
      throw schemaError(toolName, path, `${keyword} must be a non-negative integer`);
    }
  }
  if (
    typeof schema.minItems === "number" &&
    typeof schema.maxItems === "number" &&
    schema.minItems > schema.maxItems
  ) {
    throw schemaError(toolName, path, "minItems exceeds maxItems");
  }
  if (
    typeof schema.minLength === "number" &&
    typeof schema.maxLength === "number" &&
    schema.minLength > schema.maxLength
  ) {
    throw schemaError(toolName, path, "minLength exceeds maxLength");
  }
  for (const keyword of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
    const v = schema[keyword];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v))) {
      throw schemaError(toolName, path, `${keyword} must be a finite number`);
    }
  }
  if (
    typeof schema.minimum === "number" &&
    typeof schema.maximum === "number" &&
    schema.minimum > schema.maximum
  ) {
    throw schemaError(toolName, path, "minimum exceeds maximum");
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") {
      throw schemaError(toolName, path, "pattern must be a string");
    }
    try {
      new RegExp(schema.pattern);
    } catch {
      throw schemaError(toolName, path, "pattern is not a valid regular expression");
    }
  }
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const v = schema[keyword];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0) {
      throw schemaError(toolName, path, `${keyword} must be a non-empty array of schemas`);
    }
    v.forEach((sub, i) => {
      if (!isRecord(sub)) throw schemaError(toolName, `${path}.${keyword}[${i}]`, "must be a schema object");
      checkSchemaNode(sub, `${path}.${keyword}[${i}]`, depth + 1, budget, toolName);
    });
  }
}

interface Collector {
  violations: OutputSchemaViolation[];
  truncated: boolean;
}

function addViolation(
  collector: Collector,
  path: string,
  rule: string,
  expected: string,
  actual: string,
): void {
  if (collector.violations.length >= OUTPUT_SCHEMA_MAX_VIOLATIONS) {
    collector.truncated = true;
    return;
  }
  collector.violations.push({ path, rule, expected, actual });
}

function typeMatches(type: JsonType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
  }
}

function checkValue(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  depth: number,
  ancestors: Set<object>,
  collector: Collector,
): void {
  if (depth > OUTPUT_VALUE_MAX_DEPTH) {
    addViolation(collector, path, "maxDepth", `nesting within depth ${OUTPUT_VALUE_MAX_DEPTH}`, jsonTypeOf(value));
    return;
  }
  if (typeof value === "object" && value !== null) {
    if (ancestors.has(value)) {
      addViolation(collector, path, "cycle", "an acyclic JSON value", jsonTypeOf(value));
      return;
    }
    ancestors.add(value);
  }
  try {
    checkValueInner(schema, value, path, depth, ancestors, collector);
  } finally {
    if (typeof value === "object" && value !== null) ancestors.delete(value);
  }
}

function checkValueInner(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  depth: number,
  ancestors: Set<object>,
  collector: Collector,
): void {
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    addViolation(collector, path, "const", "the declared constant", jsonTypeOf(value));
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(value, option))) {
    addViolation(collector, path, "enum", "one of the declared enum values", jsonTypeOf(value));
  }
  if (schema.type !== undefined) {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as JsonType[];
    if (!types.some((type) => typeMatches(type, value))) {
      addViolation(collector, path, "type", types.join(" or "), jsonTypeOf(value));
      return; // deeper keyword checks would only cascade noise
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      addViolation(collector, path, "minimum", `>= ${schema.minimum}`, "number");
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      addViolation(collector, path, "maximum", `<= ${schema.maximum}`, "number");
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      addViolation(collector, path, "exclusiveMinimum", `> ${schema.exclusiveMinimum}`, "number");
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      addViolation(collector, path, "exclusiveMaximum", `< ${schema.exclusiveMaximum}`, "number");
    }
  }
  if (typeof value === "string") {
    // JSON Schema counts Unicode code points, not UTF-16 units.
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      addViolation(collector, path, "minLength", `at least ${schema.minLength} characters`, "string");
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      addViolation(collector, path, "maxLength", `at most ${schema.maxLength} characters`, "string");
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      addViolation(collector, path, "pattern", `a string matching /${schema.pattern}/`, "string");
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      addViolation(collector, path, "minItems", `at least ${schema.minItems} items`, "array");
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      addViolation(collector, path, "maxItems", `at most ${schema.maxItems} items`, "array");
    }
    if (isRecord(schema.items)) {
      value.forEach((item, i) =>
        checkValue(schema.items as Record<string, unknown>, item, `${path}[${i}]`, depth + 1, ancestors, collector),
      );
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const name of schema.required as string[]) {
        if (!Object.hasOwn(value, name) || value[name] === undefined) {
          addViolation(collector, `${path}.${name}`, "required", "a present property", "missing");
        }
      }
    }
    for (const [name, sub] of Object.entries(properties)) {
      if (Object.hasOwn(value, name) && value[name] !== undefined && isRecord(sub)) {
        checkValue(sub, value[name], `${path}.${name}`, depth + 1, ancestors, collector);
      }
    }
    if (schema.additionalProperties === false) {
      for (const name of Object.keys(value)) {
        if (!Object.hasOwn(properties, name)) {
          addViolation(collector, `${path}.${name}`, "additionalProperties", "no undeclared properties", jsonTypeOf(value[name]));
        }
      }
    } else if (isRecord(schema.additionalProperties)) {
      for (const name of Object.keys(value)) {
        if (!Object.hasOwn(properties, name)) {
          checkValue(schema.additionalProperties, value[name], `${path}.${name}`, depth + 1, ancestors, collector);
        }
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as Record<string, unknown>[]) {
      // Composition re-checks this same node, which is already in
      // `ancestors`; hand the sub-check a copy without it or every
      // object/array would read as a cycle.
      const subAncestors = new Set(ancestors);
      if (typeof value === "object" && value !== null) subAncestors.delete(value);
      checkValue(sub, value, path, depth + 1, subAncestors, collector);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = (schema.anyOf as Record<string, unknown>[]).some((sub) =>
      matchesQuietly(sub, value, depth, ancestors),
    );
    if (!matched) {
      addViolation(collector, path, "anyOf", "a value matching at least one declared schema", jsonTypeOf(value));
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as Record<string, unknown>[]).filter((sub) =>
      matchesQuietly(sub, value, depth, ancestors),
    ).length;
    if (matches !== 1) {
      addViolation(collector, path, "oneOf", "a value matching exactly one declared schema", jsonTypeOf(value));
    }
  }
}

function matchesQuietly(
  schema: Record<string, unknown>,
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): boolean {
  const collector: Collector = { violations: [], truncated: false };
  // The value itself is already in `ancestors` when it is an object;
  // composition re-checks the same node, so hand the sub-check a copy
  // without it or every object would read as a cycle.
  const subAncestors = new Set(ancestors);
  if (typeof value === "object" && value !== null) subAncestors.delete(value);
  checkValue(schema, value, "$", depth, subAncestors, collector);
  return collector.violations.length === 0;
}

/**
 * Check a successful payload against a tool's declared
 * `outputSchema`. The schema is assumed to have passed
 * `validateOutputSchema` (the server guarantees this for registered
 * tools); embedders validating client-side should run that first.
 */
export function validateStructuredContent(
  schema: OutputSchema,
  value: unknown,
): OutputValidationResult {
  const collector: Collector = { violations: [], truncated: false };
  checkValue(schema, value, "$", 0, new Set(), collector);
  return {
    valid: collector.violations.length === 0,
    violations: collector.violations,
    truncated: collector.truncated,
  };
}
