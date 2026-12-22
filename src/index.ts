#!/usr/bin/env node
/**
 * stdio entry point: newline-delimited JSON-RPC on stdin/stdout.
 * The API key comes from `--api-key <key>` or the AGENT_TOOLS_API_KEY
 * environment variable. Without a key the server still answers
 * initialize/tools/list, but every tools/call is rejected.
 */
import { createInterface } from "node:readline";
import { McpServer } from "./server.js";

export {
  COMPLETION_MAX_VALUES,
  McpServer,
  TOOLS,
  PROTOCOL_VERSION,
  RESOURCE_NOT_FOUND_CODE,
  SERVER_INFO,
  verifyApiKey,
} from "./server.js";
export {
  DEFAULT_MAX_PAGE_SIZE,
  InvalidCursorError,
  decodeCursor,
  encodeCursor,
  listFingerprint,
  paginate,
} from "./pagination.js";
export type { Page } from "./pagination.js";
export {
  AUDIT_RECENT_DEFAULT_LIMIT,
  AUDIT_RECENT_MAX_LIMIT,
  DISPUTE_FOCUS_COMPLETIONS,
  PROMPTS,
  PROMPT_ARGUMENT_MAX_LENGTH,
  RESOURCE_MIME_TYPE,
  RESOURCE_TEMPLATES,
  PromptArgumentError,
  ResourceUriError,
  findPrompt,
  listResources,
  parseResourceUri,
  promptArgumentCandidates,
  renderAcceptanceChecklist,
  renderDisputeBrief,
  renderPrompt,
  resourceTemplateCandidates,
  templateVariables,
  validatePromptArguments,
} from "./surface.js";
export type {
  ParsedResourceUri,
  PromptArgumentDefinition,
  PromptDefinition,
  ResourceDefinition,
  ResourceTemplateDefinition,
} from "./surface.js";
export type { McpServerOptions } from "./server.js";
export {
  AuditLog,
  TokenBucketRateLimiter,
  TOOL_ERROR_TAXONOMY,
  canonicalJson,
  fingerprintApiKey,
  hashArguments,
} from "./audit.js";
export type {
  AuditAction,
  AuditLogOptions,
  RateLimitDecision,
  RateLimitOptions,
  ToolCallAuditRecord,
  ToolCallOutcome,
  ToolErrorCategory,
  ToolErrorMapping,
} from "./audit.js";
export { AgentToolsEngine, EngineError, TASK_EVENTS, allowedEventsForState } from "./engine.js";
export type { Task, TaskState, TaskEvent, EscrowQuote, SettlementStatus } from "./engine.js";

function apiKeyFromArgs(argv: string[]): string | undefined {
  const i = argv.indexOf("--api-key");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  return process.env.AGENT_TOOLS_API_KEY;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isMain) {
  const apiKey = apiKeyFromArgs(process.argv.slice(2));
  const server = new McpServer(apiKey !== undefined ? { apiKey } : {});
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    const response = server.handleLine(line);
    if (response !== null) process.stdout.write(`${response}\n`);
  });
}
