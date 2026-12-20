/**
 * MCP (Model Context Protocol) server speaking JSON-RPC 2.0 over
 * newline-delimited stdio, zero runtime dependencies.
 *
 * Supported methods: `initialize`, `ping`, `tools/list`, `tools/call`.
 * Messages without an `id` are notifications and are never answered.
 * `tools/call` requires a per-call API key (`params.apiKey`) checked in
 * constant time against the key the server was constructed with; a
 * missing or wrong key returns a JSON-RPC error and the tool is not run.
 *
 * Every `tools/call` attempt is audited (see `audit.ts`): timestamp, key
 * fingerprint (never the plaintext key), tool name, argument hash,
 * classified outcome, and duration, kept in a bounded in-process ring and
 * exportable as NDJSON. Authenticated calls pass a per-key token-bucket
 * rate limiter before the tool runs; an over-limit call is rejected with
 * `RATE_LIMITED` and never executes.
 *
 * Error taxonomy: every failure is classified into one of five categories
 * (`AUTH_FAILED`, `UNKNOWN_TOOL`, `INVALID_ARGUMENTS`,
 * `TOOL_EXECUTION_FAILED`, `RATE_LIMITED`; see `TOOL_ERROR_TAXONOMY` in
 * `audit.ts` for the wire mapping) and carries a named `data.code`:
 * - JSON-RPC errors: PARSE_ERROR (-32700), INVALID_REQUEST (-32600),
 *   METHOD_NOT_FOUND (-32601), INVALID_PARAMS (-32602),
 *   UNAUTHORIZED (-32001), UNKNOWN_TOOL (-32002), RATE_LIMITED (-32003).
 * - Tool execution errors (domain failures such as INVALID_TRANSITION or
 *   NOT_FOUND) follow MCP convention: a normal result with `isError: true`
 *   and the named code plus `category: "TOOL_EXECUTION_FAILED"` inside
 *   `structuredContent`.
 *
 * `handleLine` never throws: malformed input yields an error response,
 * not a crashed process.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { AgentToolsEngine, EngineError, TASK_EVENTS } from "./engine.js";
import {
  AuditLog,
  TokenBucketRateLimiter,
  fingerprintApiKey,
  hashArguments,
  type RateLimitOptions,
  type ToolCallAuditRecord,
  type ToolCallOutcome,
  type ToolErrorCategory,
} from "./audit.js";

export const PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "agent-tools-mcp", version: "0.2.0" } as const;

type JsonRpcId = string | number | null;

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "task.create",
    description: "Create a task in DRAFT state with an integer-cent amount.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        amountCents: { type: "integer", minimum: 0 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["title", "amountCents"],
      additionalProperties: false,
    },
  },
  {
    name: "task.advance",
    description:
      "Advance a task with a lifecycle event: publish, start, submit, approve, pay, or cancel.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        event: { type: "string", enum: [...TASK_EVENTS] },
      },
      required: ["id", "event"],
      additionalProperties: false,
    },
  },
  {
    name: "task.get",
    description: "Fetch a task by id, including its lifecycle history.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "escrow.quote",
    description:
      "Quote an escrow deposit: fee in basis points (default 250) rounded up to the next cent, charged on top of the amount.",
    inputSchema: {
      type: "object",
      properties: {
        amountCents: { type: "integer", minimum: 0 },
        feeBps: { type: "integer", minimum: 0, maximum: 10000 },
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
      },
      required: ["amountCents"],
      additionalProperties: false,
    },
  },
  {
    name: "settlement.status",
    description: "Report the settlement state derived from a task's lifecycle state.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
];

/** Constant-time API-key comparison (hash first so lengths never leak). */
export function verifyApiKey(expected: string | undefined, provided: unknown): boolean {
  if (typeof expected !== "string" || expected === "") return false;
  if (typeof provided !== "string" || provided === "") return false;
  const a = createHash("sha256").update(expected, "utf8").digest();
  const b = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(a, b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function result(id: JsonRpcId, value: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: value });
}

function rpcError(
  id: JsonRpcId,
  code: number,
  name: string,
  message: string,
  extra: { category?: ToolErrorCategory; retryAfterMs?: number } = {},
): string {
  const data: Record<string, unknown> = { code: name };
  if (extra.category !== undefined) data.category = extra.category;
  if (extra.retryAfterMs !== undefined) data.retryAfterMs = extra.retryAfterMs;
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } });
}

function toolSuccess(payload: unknown): unknown {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function toolError(code: string, message: string): unknown {
  return {
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: { error: { code, message, category: "TOOL_EXECUTION_FAILED" } },
    isError: true,
  };
}

class ParamError extends Error {}

function reqString(args: Record<string, unknown>, field: string): string {
  const v = args[field];
  if (typeof v !== "string" || v === "") throw new ParamError(`${field} must be a non-empty string`);
  return v;
}

function reqInt(args: Record<string, unknown>, field: string): number {
  const v = args[field];
  if (typeof v !== "number" || !Number.isInteger(v)) throw new ParamError(`${field} must be an integer`);
  return v;
}

function optInt(args: Record<string, unknown>, field: string): number | undefined {
  return args[field] === undefined ? undefined : reqInt(args, field);
}

function optString(args: Record<string, unknown>, field: string): string | undefined {
  return args[field] === undefined ? undefined : reqString(args, field);
}

function checkKeys(args: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new ParamError(`unknown argument: ${key}`);
  }
}

export interface McpServerOptions {
  apiKey?: string;
  engine?: AgentToolsEngine;
  /** Pre-built audit log; takes precedence over `auditCapacity`. */
  auditLog?: AuditLog;
  /** Audit ring capacity when no `auditLog` is supplied. Default 1000. */
  auditCapacity?: number;
  /**
   * Per-key token-bucket limits. Defaults: capacity 60, refill 10/second.
   * Pass `false` to disable rate limiting (auditing stays on).
   */
  rateLimit?: RateLimitOptions | false;
  /** Millisecond clock for audit timestamps, durations, and refill. */
  now?: () => number;
}

export class McpServer {
  readonly engine: AgentToolsEngine;
  readonly auditLog: AuditLog;
  readonly rateLimiter: TokenBucketRateLimiter | null;
  private readonly apiKey: string | undefined;
  private readonly now: () => number;

  constructor(options: McpServerOptions = {}) {
    this.engine = options.engine ?? new AgentToolsEngine();
    this.apiKey = options.apiKey;
    this.now = options.now ?? (() => Date.now());
    this.auditLog =
      options.auditLog ??
      new AuditLog(options.auditCapacity !== undefined ? { capacity: options.auditCapacity } : {});
    this.rateLimiter =
      options.rateLimit === false
        ? null
        : new TokenBucketRateLimiter({ ...(options.rateLimit ?? {}), now: this.now });
  }

  /** Audit records for every tools/call attempt, oldest first. */
  auditEntries(): ToolCallAuditRecord[] {
    return this.auditLog.entries();
  }

  /** The audit log as NDJSON (one JSON record per line). */
  exportAuditNdjson(): string {
    return this.auditLog.exportNdjson();
  }

  /** Handle one newline-delimited JSON-RPC message. Returns null for notifications. */
  handleLine(line: string): string | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, "PARSE_ERROR", "input is not valid JSON");
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      return rpcError(null, -32600, "INVALID_REQUEST", "expected a JSON-RPC 2.0 request object");
    }
    const hasId = "id" in parsed && parsed.id !== undefined;
    const id: JsonRpcId =
      typeof parsed.id === "string" || typeof parsed.id === "number" ? parsed.id : null;
    if (!hasId) return null; // notification: never answered
    try {
      return this.dispatch(id, parsed.method, parsed.params);
    } catch (err) {
      // Last-resort guard: a handler bug must surface as an error, not a crash.
      const message = err instanceof Error ? err.message : "internal error";
      return rpcError(id, -32603, "INTERNAL_ERROR", message);
    }
  }

  private dispatch(id: JsonRpcId, method: string, params: unknown): string {
    switch (method) {
      case "initialize":
        return result(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case "ping":
        return result(id, {});
      case "tools/list":
        return result(id, { tools: TOOLS });
      case "tools/call":
        return this.callTool(id, params);
      default:
        return rpcError(id, -32601, "METHOD_NOT_FOUND", `unknown method: ${method}`);
    }
  }

  private callTool(id: JsonRpcId, params: unknown): string {
    const startedAtMs = this.now();
    const toolName =
      isRecord(params) && typeof params.name === "string" ? params.name : "(missing)";
    const keyFingerprint = fingerprintApiKey(isRecord(params) ? params.apiKey : undefined);
    const argsHash = hashArguments(isRecord(params) ? params.arguments : null);
    const finish = (response: string, outcome: ToolCallOutcome, errorCode?: string): string => {
      this.auditLog.append({
        at: new Date(startedAtMs).toISOString(),
        keyFingerprint,
        tool: toolName,
        argsHash,
        outcome,
        durationMs: Math.max(0, this.now() - startedAtMs),
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
      return response;
    };

    if (!isRecord(params) || typeof params.name !== "string") {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "tools/call requires params.name", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    if (!verifyApiKey(this.apiKey, params.apiKey)) {
      return finish(
        rpcError(id, -32001, "UNAUTHORIZED", "missing or incorrect API key", {
          category: "AUTH_FAILED",
        }),
        "AUTH_FAILED",
        "UNAUTHORIZED",
      );
    }
    // Rate limiting runs after auth (failed attempts never consume an
    // authenticated key's quota) and before execution (an over-limit
    // call must not run the tool).
    if (this.rateLimiter !== null) {
      const decision = this.rateLimiter.tryAcquire(keyFingerprint);
      if (!decision.allowed) {
        return finish(
          rpcError(id, -32003, "RATE_LIMITED", "rate limit exceeded for this API key", {
            category: "RATE_LIMITED",
            retryAfterMs: decision.retryAfterMs,
          }),
          "RATE_LIMITED",
          "RATE_LIMITED",
        );
      }
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(args)) {
      return finish(
        rpcError(id, -32602, "INVALID_PARAMS", "params.arguments must be an object", {
          category: "INVALID_ARGUMENTS",
        }),
        "INVALID_ARGUMENTS",
        "INVALID_PARAMS",
      );
    }
    try {
      switch (params.name) {
        case "task.create": {
          checkKeys(args, ["title", "amountCents", "currency"]);
          const currency = optString(args, "currency");
          const task = this.engine.createTask({
            title: reqString(args, "title"),
            amountCents: reqInt(args, "amountCents"),
            ...(currency !== undefined ? { currency } : {}),
          });
          return finish(result(id, toolSuccess(task)), "SUCCESS");
        }
        case "task.advance": {
          checkKeys(args, ["id", "event"]);
          const event = reqString(args, "event");
          if (!(TASK_EVENTS as string[]).includes(event)) {
            throw new ParamError(`event must be one of: ${TASK_EVENTS.join(", ")}`);
          }
          const task = this.engine.advanceTask(
            reqString(args, "id"),
            event as (typeof TASK_EVENTS)[number],
          );
          return finish(result(id, toolSuccess(task)), "SUCCESS");
        }
        case "task.get": {
          checkKeys(args, ["id"]);
          return finish(result(id, toolSuccess(this.engine.getTask(reqString(args, "id")))), "SUCCESS");
        }
        case "escrow.quote": {
          checkKeys(args, ["amountCents", "feeBps", "currency"]);
          const feeBps = optInt(args, "feeBps");
          const currency = optString(args, "currency");
          const quote = this.engine.quoteEscrow({
            amountCents: reqInt(args, "amountCents"),
            ...(feeBps !== undefined ? { feeBps } : {}),
            ...(currency !== undefined ? { currency } : {}),
          });
          return finish(result(id, toolSuccess(quote)), "SUCCESS");
        }
        case "settlement.status": {
          checkKeys(args, ["taskId"]);
          return finish(
            result(id, toolSuccess(this.engine.settlementStatus(reqString(args, "taskId")))),
            "SUCCESS",
          );
        }
        default:
          return finish(
            rpcError(id, -32002, "UNKNOWN_TOOL", `unknown tool: ${params.name}`, {
              category: "UNKNOWN_TOOL",
            }),
            "UNKNOWN_TOOL",
            "UNKNOWN_TOOL",
          );
      }
    } catch (err) {
      if (err instanceof ParamError) {
        return finish(
          rpcError(id, -32602, "INVALID_PARAMS", err.message, { category: "INVALID_ARGUMENTS" }),
          "INVALID_ARGUMENTS",
          "INVALID_PARAMS",
        );
      }
      if (err instanceof EngineError) {
        return finish(result(id, toolError(err.code, err.message)), "TOOL_EXECUTION_FAILED", err.code);
      }
      const message = err instanceof Error ? err.message : "internal error";
      return finish(
        rpcError(id, -32603, "INTERNAL_ERROR", message, { category: "TOOL_EXECUTION_FAILED" }),
        "TOOL_EXECUTION_FAILED",
        "INTERNAL_ERROR",
      );
    }
  }
}
