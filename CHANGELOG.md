# Changelog

## 0.1.0

- Initial release: MCP server over stdio (JSON-RPC 2.0) with `initialize`, `ping`, `tools/list`, `tools/call`.
- Five tools: `task.create`, `task.advance`, `task.get`, `escrow.quote`, `settlement.status`, backed by a self-contained in-memory task/escrow engine.
- Per-call API-key auth with constant-time comparison; named error codes for protocol, auth, parameter, and domain failures.
- Scripted demo (`npm run demo`) and 21 protocol/engine tests.
