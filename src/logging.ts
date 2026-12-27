/**
 * MCP logging: `logging/setLevel` and `notifications/message`.
 *
 * The client controls verbosity: it sends `logging/setLevel` with
 * one of the eight RFC 5424 severity levels, and from then on the
 * server may send `notifications/message` for log records at or
 * above that level — `{ level, logger, data }`, where `logger`
 * names the emitting component and `data` is arbitrary JSON. A
 * record below the threshold is never put on the wire; it is
 * filtered and counted, so the filtering itself is observable.
 *
 * The threshold is per-session, in-process state: it starts at
 * `info`, a fresh `initialize` (a new session, e.g. after a
 * reconnect) resets it to that default, and nothing is persisted.
 * Without a notification sink there is nowhere to deliver log
 * records, so the server does not advertise the `logging`
 * capability and `logging/setLevel` fails closed — capability
 * advertisement always matches what the process can actually do,
 * as with subscriptions.
 *
 * Log `data` is capped: a handler that could attach unbounded
 * payloads to the notification channel could flood the client, so
 * the serialized form must fit `LOG_DATA_MAX_CHARS`, and values
 * JSON cannot represent (undefined, functions, symbols, bigints,
 * circular structures) are rejected before anything is sent.
 * Built-in log records carry event names, tool names, and error
 * codes only — never tool arguments, API keys, or user input.
 */

/** RFC 5424 severity levels, least to most severe (the MCP logging set). */
export const LOG_LEVELS = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
] as const;

/** One RFC 5424 severity level. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Threshold a session starts with, and resets to on fresh `initialize`. */
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

/** Hard cap on a logger name, so the field stays a label, not a payload. */
export const LOGGER_NAME_MAX_LENGTH = 128;

/** Hard cap on the JSON-serialized log `data`, so a handler cannot flood the channel. */
export const LOG_DATA_MAX_CHARS = 8192;

/** Thrown when an embedder emits a malformed log record. */
export class LogValidationError extends Error {
  readonly code = "INVALID_LOG";
  constructor(message: string) {
    super(message);
    this.name = "LogValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is one of the eight RFC 5424 level names. */
export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * Numeric severity of a level: `debug` is 0, `emergency` is 7.
 * A record is delivered when its severity is at or above the
 * session threshold's severity.
 */
export function logSeverity(level: LogLevel): number {
  return LOG_LEVELS.indexOf(level);
}

/**
 * Parse `logging/setLevel` params. Exactly one `level` naming an
 * RFC 5424 severity; unknown keys fail closed (as everywhere else
 * on this server), with `_meta` allowed so a client can send one
 * params shape everywhere. A malformed level is an error, never a
 * silent keep-the-old-threshold: the client must learn its
 * verbosity request did not take effect.
 */
export function parseSetLevelParams(
  params: unknown,
): { level: LogLevel } | { error: string } {
  if (!isRecord(params)) return { error: "logging/setLevel params must be an object" };
  for (const key of Object.keys(params)) {
    if (key !== "level" && key !== "_meta") {
      return { error: `unknown argument: ${key}` };
    }
  }
  if (!isLogLevel(params.level)) {
    return {
      error: `logging/setLevel params.level must be one of: ${LOG_LEVELS.join(", ")}`,
    };
  }
  return { level: params.level };
}

/**
 * Validate one log record before it goes on the wire: a known
 * level, a non-empty logger name within the cap, and `data` that
 * JSON can represent within the size cap. Throws
 * `LogValidationError` — embedder misuse should be loud, matching
 * progress validation. Returns the record unchanged.
 */
export function validateLogMessage(
  level: LogLevel,
  logger: string,
  data: unknown,
): { level: LogLevel; logger: string; data: unknown } {
  if (!isLogLevel(level)) {
    throw new LogValidationError(
      `log level must be one of: ${LOG_LEVELS.join(", ")}, got ${String(level)}`,
    );
  }
  if (typeof logger !== "string" || logger === "") {
    throw new LogValidationError("logger must be a non-empty string");
  }
  if (logger.length > LOGGER_NAME_MAX_LENGTH) {
    throw new LogValidationError(`logger exceeds ${LOGGER_NAME_MAX_LENGTH} characters`);
  }
  if (data === undefined) {
    throw new LogValidationError("log data must be a JSON value, got undefined");
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(data);
  } catch {
    throw new LogValidationError("log data is not JSON-serializable (circular structure?)");
  }
  if (serialized === undefined) {
    throw new LogValidationError("log data must be a JSON value");
  }
  if (serialized.length > LOG_DATA_MAX_CHARS) {
    throw new LogValidationError(
      `log data serializes to ${serialized.length} characters, over the ${LOG_DATA_MAX_CHARS}-character cap`,
    );
  }
  return { level, logger, data };
}
