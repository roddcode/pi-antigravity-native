# Pi Antigravity Native

> A Google Antigravity ACP bridge for Pi Coding Agent and Gentle Shell.

**Pi owns the agent loop. Antigravity provides the models.**

`@roddcode/pi-antigravity-native` connects Google's official `agy acp` server to [Pi Coding Agent](https://pi.dev) and [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) (CLI and GPUI Desktop) without replacing Pi's conversation history, tool execution, permissions, or extensions.

## Why this architecture

- **Native Pi tools & cards:** When the model requests a tool, the ACP turn is cancelled immediately (`nothing parked`) and Pi executes the tool natively with its own permissions, UI cards, and hooks. Long-running tools and human dialogs have no 180s MCP timeout.
- **Native reasoning streaming:** `agent_thought_chunk` frames stream directly into Pi's `thinking_start` / `thinking_delta` / `thinking_end` events — no synthetic `Thought 0.0s` blocks or generic wrapper cards.
- **Gemini and Claude over one official protocol:** Uses `agy acp` (verified on `agy 1.5.25`), avoiding fragile `stream-json` parsing and localhost MCP server registration.
- **Default-agent quota rate:** Runs `agy` as its default agent (`agentScript=false`), avoiding the custom-agent quota multiplier introduced in `agy 1.5.17+`.
- **Live quota inspection:** `/agy-native quota` queries `agy --print /usage --output-format json` (0 tokens consumed) and propagates cached quota headers via Pi's `onResponse` hook.
- **Windows-hardened lifecycle:** Atomic file writes with Windows rename retries, `System32\taskkill.exe` process-tree cleanup, exclusive cross-process conversation locks with stale-PID takeover guards, and per-start log files.
- **Zero runtime npm dependencies:** Built strictly on Node.js 22+ built-ins (`node:sqlite`, `node:child_process`, `node:crypto`) and Pi's peer APIs.

## Requirements

- Node.js `>= 22.19.0`
- Google Antigravity CLI (`agy >= 1.5.1`, tested on `1.5.25`) signed in with an eligible Google account
- Pi Coding Agent (`@earendil-works/pi-coding-agent >= 1.7.0`) or Gentle Shell CLI / Desktop

## Installation

### From npm (once published)

```sh
pi install npm:@roddcode/pi-antigravity-native
# or in Gentle Shell
gentle-shell install npm:@roddcode/pi-antigravity-native
```

### From a local checkout

```sh
pnpm install
pi install /absolute/path/to/pi-antigravity-native
# or
gentle-shell install /absolute/path/to/pi-antigravity-native
```

> Do not load another Antigravity bridge concurrently; provider IDs (`agy/*`) and commands can overlap.

## Commands

| Command | Purpose |
|---|---|
| `/agy-native` | Interactive accounts & settings menu (TUI) or status summary (RPC/headless) |
| `/agy-native doctor [id]` | Sanitized host, transport, handshake, compatibility, and model report |
| `/agy-native quota [id]` | Live 5-hour and weekly quota limits from `agy /usage` (0 tokens) |
| `/agy-native status` | Process state and pooled session counts per account |
| `/agy-native accounts` | List configured accounts, providers, and masked emails |
| `/agy-native add <id> [alias]` | Add an extra Antigravity account (`agy-<alias>`) |
| `/agy-native login <id>` | Sign in an extra account via `agy acp --login` |
| `/agy-native models [id]` | List models advertised by the account's `agy` process |
| `/agy-native reset [id\|all]` | Stop `agy` process(es) and clear pooled sessions |

## Gentle Shell CLI & Desktop (GPUI/RPC)

Gentle Shell Desktop runs `gentle-shell --mode rpc` per tab. Because this extension uses Pi's public provider contract and falls back to `ui.select` / `ui.input` / `ui.confirm` outside TUI mode, no Rust changes are required. Engram, Gentle Agents, Gentle Review, and Pi skills remain owned by the host.

## Non-goals

`pi-antigravity-native` is strictly a model provider bridge. It is **not**:

- Another agent harness or replacement for Pi / Gentle Shell
- A memory system (use Engram) or subagent orchestrator (use Gentle Agents / Pi subagents)
- An unofficial reimplementation of Google's Antigravity API
- A UI framework or an automatic retry engine for mutating tool calls

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — technical contracts, lifecycle, and enforced invariants
- [SECURITY.md](SECURITY.md) — threat model, credential isolation, and permission boundaries
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — empirical verification matrix
- [CHANGELOG.md](CHANGELOG.md) — release history
- [NOTICE.md](NOTICE.md) — upstream MIT attributions (`@timmyjl12/pi-agy-bridge`, `pi-claude-code`, `pi-antigravity-bridge`)

## License

MIT. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
