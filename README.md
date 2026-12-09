# Pi Antigravity Native

[![npm version](https://img.shields.io/npm/v/@roddcode/pi-antigravity-native)](https://www.npmjs.com/package/@roddcode/pi-antigravity-native)
[![CI](https://github.com/roddcode/pi-antigravity-native/actions/workflows/ci.yml/badge.svg)](https://github.com/roddcode/pi-antigravity-native/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Use Google Antigravity models (Gemini and Claude) in [Pi Coding Agent](https://pi.dev) and [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) through Google's official `agy acp` CLI, keeping Pi's native tools, permissions, conversation history, and extensions.

## Install

From npm:

```sh
pi install npm:@roddcode/pi-antigravity-native
# or in Gentle Shell
gentle-shell install npm:@roddcode/pi-antigravity-native
```

From a local checkout:

```sh
pnpm install
pi install /absolute/path/to/pi-antigravity-native
# or
gentle-shell install /absolute/path/to/pi-antigravity-native
```

Requires Node.js `>= 22.19.0`, a signed-in Google Antigravity CLI (`agy >= 1.5.1`; see the compatibility matrix for tested versions), and Pi Coding Agent `>= 1.7.0` or Gentle Shell.

> Do not load another Antigravity bridge at the same time; provider IDs (`agy/*`) will collide.

## Quickstart

After installing, open Pi or Gentle Shell and verify the setup:

1. Run `/agy-native doctor` to check the `agy` handshake, host detection, and advertised models.
2. Run `/agy-native quota` to inspect the default account's 5-hour and weekly limits (0 tokens: it runs `agy usage --json`, not a turn).
3. Run `/model` and select an `agy/*` Gemini or Claude model.

## Why not an MCP-based Antigravity bridge?

Several Antigravity bridges expose Pi's tools through a local MCP server and keep the ACP turn parked while tools execute. This extension hands execution back to Pi: when the model requests a tool, the bridge cancels the ACP turn immediately (`nothing parked`) and returns `stopReason: "toolUse"`. Pi runs the tool with its own approval gates, UI cards, hooks, and without a 180-second MCP timeout.

Reasoning frames (`agent_thought_chunk`) stream directly into Pi's native `thinking_start`, `thinking_delta`, and `thinking_end` events. Image inputs are forwarded as ACP image blocks with SHA-256 digests so warm session reuse stays intact.

**Multiple accounts for inference.** Extra Antigravity accounts register their own model providers (`agy-<alias>`). You can select models from those accounts independently of the default account.

**Quota display.** Only the default account in Google sign-in mode can report subscription quota. `agy usage --json` cannot query a secondary account, and API-key mode does not report subscription quota. Neither shows quota from a different account. For the default Google account, Gentle Shell displays the active model family's quota through `gentle-pi:usage-source/v1`; standalone Pi uses a status-bar chip and warns at 20% and 0%. The source is registered only after the stored sign-in mode is read, it stops answering when that mode changes, and a fraction outside the source's `[0, 1]` domain is rejected rather than shown.

Sessions run with `agy`'s default agent (`agentScript=false`) to avoid the 4x custom-agent quota multiplier introduced in `agy 1.5.17+`. The package has zero runtime npm dependencies (Node 22+ built-ins only) and handles Windows process cleanup (`taskkill.exe`), atomic writes, and PID-checked conversation locks natively.

This package is only a model provider bridge. Pi and Gentle Shell continue to own the agent loop, memory (Engram), subagents, and extensions.

## Commands

| Command | Purpose |
|---|---|
| `/agy-native` | Interactive accounts & settings menu (TUI) or status summary (RPC/headless) |
| `/agy-native doctor [id]` | Sanitized host, transport, handshake, compatibility, and model report |
| `/agy-native quota [id]` | 5-hour and weekly limits for the default account, from `agy usage --json` (0 tokens). An extra account or an API-key account reports that its quota is unavailable rather than showing another account's numbers |
| `/agy-native status` | Process state and pooled session counts per account |
| `/agy-native accounts` | List configured accounts, providers, and masked emails |
| `/agy-native add <id> [alias]` | Add an extra Antigravity account (`agy-<alias>`) |
| `/agy-native login <id>` | Sign in an extra account via `agy acp --login` |
| `/agy-native models [id]` | List models advertised by the account's `agy` process |
| `/agy-native reset [id\|all]` | Stop `agy` process(es) and clear pooled sessions |

## Compatibility

| Environment | Status |
|---|---|
| Antigravity CLI (`agy acp`) | Contract probe on `1.5.26`; separate authenticated check of `agy usage --json` |
| Gentle Shell (CLI & GPUI Desktop) | Verified live on Windows 11 (RPC, native tools, thinking, Engram) |
| Pi Coding Agent (`>= 1.7.0`) | Verified live on Windows 11 (`1.7.0`, thinking streaming, native tools) |
| OS & Node | Windows 11, Linux, and macOS verified in CI on Node 22 and 24 |

Full empirical matrix: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Troubleshooting

- **`agy` not found or not signed in:** Confirm `agy --version` works in your shell, sign in with `agy`, and rerun `/agy-native doctor`.
- **Duplicate or conflicting `agy/*` models:** Uninstall any other Antigravity bridge extension before loading `@roddcode/pi-antigravity-native`.
- **HTTP 429 / quota exhausted:** Run `/agy-native quota` (0 tokens) to check 5-hour and weekly buckets for Gemini vs Claude/GPT on the default account, or add a second account via `/agy-native add`.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** a model whose provider or API does not belong to the Antigravity account was handed to the bridge and refused before anything ran. Use `/model` to reselect a model from the current provider for that account (`agy` or `agy-<alias>`).
- **Stuck session after an interrupted turn:** Run `/agy-native reset` (or `/agy-native reset all`) to terminate background `agy` processes and clear pooled sessions.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): module boundaries, `nothing parked` lifecycle, and invariants
- [SECURITY.md](SECURITY.md): threat model, credential isolation, and permission boundaries
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified environments and pending checks
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): upstream MIT licenses (`@timmyjl12/pi-agy-bridge`, `pi-claude-code`, `pi-antigravity-bridge`)

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
