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
 * Error taxonomy (every error carries a named `data.code`):
 * - JSON-RPC errors: PARSE_ERROR (-32700), INVALID_REQUEST (-32600),
 *   METHOD_NOT_FOUND (-32601), INVALID_PARAMS (-32602),
 *   UNAUTHORIZED (-32001), UNKNOWN_TOOL (-32002).
 * - Tool execution errors (domain failures such as INVALID_TRANSITION or
 *   NOT_FOUND) follow MCP convention: a normal result with `isError: true`
 *   and the named code inside `structuredContent`.
 *
 * `handleLine` never throws: malformed input yields an error response,
 * not a crashed process.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { AgentToolsEngine, EngineError, TASK_EVENTS } from "./engine.js";

export const PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "agent-tools-mcp", version: "0.1.0" } as const;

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

function rpcError(id: JsonRpcId, code: number, name: string, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data: { code: name } } });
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
    structuredContent: { error: { code, message } },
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
}

export class McpServer {
  readonly engine: AgentToolsEngine;
  private readonly apiKey: string | undefined;

  constructor(options: McpServerOptions = {}) {
    this.engine = options.engine ?? new AgentToolsEngine();
    this.apiKey = options.apiKey;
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
    if (!isRecord(params) || typeof params.name !== "string") {
      return rpcError(id, -32602, "INVALID_PARAMS", "tools/call requires params.name");
    }
    if (!verifyApiKey(this.apiKey, params.apiKey)) {
      return rpcError(id, -32001, "UNAUTHORIZED", "missing or incorrect API key");
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(args)) {
      return rpcError(id, -32602, "INVALID_PARAMS", "params.arguments must be an object");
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
          return result(id, toolSuccess(task));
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
          return result(id, toolSuccess(task));
        }
        case "task.get": {
          checkKeys(args, ["id"]);
          return result(id, toolSuccess(this.engine.getTask(reqString(args, "id"))));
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
          return result(id, toolSuccess(quote));
        }
        case "settlement.status": {
          checkKeys(args, ["taskId"]);
          return result(id, toolSuccess(this.engine.settlementStatus(reqString(args, "taskId"))));
        }
        default:
          return rpcError(id, -32002, "UNKNOWN_TOOL", `unknown tool: ${params.name}`);
      }
    } catch (err) {
      if (err instanceof ParamError) {
        return rpcError(id, -32602, "INVALID_PARAMS", err.message);
      }
      if (err instanceof EngineError) {
        return result(id, toolError(err.code, err.message));
      }
      throw err;
    }
  }
}
