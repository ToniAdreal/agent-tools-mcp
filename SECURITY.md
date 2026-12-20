# Security

This is a demo-grade MCP server. The API key is a shared secret compared in constant time; it is not a substitute for real authentication, authorization, or transport security. State is in-memory and per-process. Do not expose this server to untrusted networks, and do not reuse a production key with it. The escrow quotes are arithmetic only — no funds move.

Tool-call audit records store key fingerprints and argument hashes, never plaintext keys or argument values. The audit ring and the per-key rate-limit buckets are in-process only: they reset on restart, are not shared across processes, and the limiter runs after authentication, so it does not throttle credential guessing.
