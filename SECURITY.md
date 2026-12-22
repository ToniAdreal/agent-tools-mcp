# Security

This is a demo-grade MCP server. The API key is a shared secret compared in constant time; it is not a substitute for real authentication, authorization, or transport security. State is in-memory and per-process. Do not expose this server to untrusted networks, and do not reuse a production key with it. The escrow quotes are arithmetic only — no funds move.

List cursors are validated fail-closed (tampered, stale, or cross-list cursors return `INVALID_CURSOR` and no page), carry no authority, and guarded lists re-check the API key on every page; `completion/complete` requires the same key because its candidates include existing task ids. Resource URIs are parsed fail-closed (scheme allowlist, single-segment ids, no traversal or percent-encoding) before any lookup, and resource reads and prompt gets require the same per-call key as tool calls. Prompt template arguments are inserted into rendered prompts verbatim; treat prompt output as caller-controlled text.

Tool-call, resource-read, prompt-get, and completion audit records store key fingerprints and argument hashes, never plaintext keys, resource ids, or argument values. The audit ring and the per-key rate-limit buckets are in-process only: they reset on restart, are not shared across processes, and the limiter runs after authentication, so it does not throttle credential guessing.
