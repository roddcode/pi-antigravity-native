# Notice

**Pi Antigravity Native** (`@roddcode/pi-antigravity-native`) is an independent package built on top of the MIT-licensed `@timmyjl12/pi-agy-bridge` (`0.5.3`) and preserves all upstream attributions:

- **@timmyjl12/pi-agy-bridge** (Copyright (c) 2026 timmyjl12, MIT) — core ACP provider, `nothing parked` turn architecture, default-agent quota handling, session pool, conversation locking, SQLite resume, and Windows process-tree cleanup.
- **pi-claude-code** (Copyright (c) 2026 Armin Ronacher, MIT) — the architecture this package ports: pi keeps the conversation, approvals and tool execution; the vendor CLI is used only as the model; the pi-ai `createProvider` integration, event-stream mapping and warm-session reuse rules follow its design. Source: https://github.com/earendil-works/pi-claude-code
- **pi-antigravity-bridge** (Copyright (c) 2026 EstebanForge, MIT) — `src/acp/jsonrpc.ts`, `src/acp/process-tree.ts` and `src/acp/frame-guard.ts` are derived from that project. Source: https://github.com/EstebanForge/pi-extensions

This package talks to Google's official `agy acp` server. It does not read, store or forward Antigravity credentials and does not redirect agy's upstream endpoint.
