# Pi Antigravity Native

[![npm version](https://img.shields.io/npm/v/@roddcode/pi-antigravity-native)](https://www.npmjs.com/package/@roddcode/pi-antigravity-native)
[![CI](https://github.com/roddcode/pi-antigravity-native/actions/workflows/ci.yml/badge.svg)](https://github.com/roddcode/pi-antigravity-native/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Use Google Antigravity models (Gemini and Claude) in [Pi Coding Agent](https://pi.dev) and [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) through Google's own `agy acp` server.

Pi keeps the agent loop, tools, permissions, history and extensions. `agy` is the model backend.

```sh
pi install npm:@roddcode/pi-antigravity-native
# Gentle Shell
gentle-shell install npm:@roddcode/pi-antigravity-native
```

Node.js `>= 22.19.0`, a signed-in Antigravity CLI (`agy >= 1.5.1`), and Pi `>= 1.7.0` or Gentle Shell.

> Do not load another Antigravity bridge at the same time: provider IDs (`agy/*`) collide.

## What you get

| Capability | What it means in practice |
|---|---|
| Tools stay in Pi | On a tool call the bridge cancels the ACP turn and returns `stopReason: "toolUse"`. Pi runs the tool with its own approvals, cards and hooks, with no parked turn and no 180-second MCP timeout. |
| Reasoning streams natively | `agent_thought_chunk` becomes Pi's `thinking_start` / `thinking_delta` / `thinking_end`, so thinking folds behave as they do with any other provider. |
| Real images | Image inputs travel as ACP image blocks with SHA-256 digests, so warm session reuse survives a pasted screenshot. |
| Quota without spending a turn | On the versions measured so far (`1.5.25` and `1.5.26`), `agy usage --json` runs no turn and reports the default Google account's 5-hour and weekly windows, answering even while the quota is exhausted. Gentle Shell shows them through `gentle-pi:usage-source/v1`; standalone Pi gets a status chip and warnings at 20% and 0%. |
| Failures you can report | A classified failure carries a stable `code` in `AssistantMessage.diagnostics`, beside the readable message, so a `/bug` report names what happened instead of quoting a sentence. |
| Several accounts | Extra accounts register their own providers (`agy-<alias>`), so a model list can span accounts. |
| Cross-platform lifecycle | Zero direct runtime npm dependencies; the only peers are the Pi packages the host already provides. Process trees, atomic writes and PID-checked conversation locks are implemented against Node 22+ built-ins, `taskkill /T` on Windows and process groups on POSIX. |

Two things it deliberately does not do: it never reads, stores or transmits the Google OAuth credentials of your sign-in, and it never shows one account's quota under another account's name. In the explicit API-key mode the key you configure is stored in that account's own directory and is never logged. An extra account or an API-key account reports quota as unavailable, because `agy usage` cannot address it.

## Quickstart

1. `/agy-native doctor` checks the `agy` handshake, host detection and advertised models.
2. `/agy-native quota` reads the default account's 5-hour and weekly limits through `agy usage --json`, which spent no turn in the versions measured.
3. `/model` lists the `agy/*` Gemini and Claude models.

Sessions run with `agy`'s default agent (`agentScript=false`), so they cost what the CLI charges for a normal session.

## Commands

| Command | Purpose |
|---|---|
| `/agy-native` | Accounts and settings menu (TUI) or status summary (RPC/headless) |
| `/agy-native doctor [id]` | Sanitized host, transport, handshake, compatibility and model report |
| `/agy-native quota [id]` | 5-hour and weekly limits for the default account, from `agy usage --json` (no turn spent in the measured versions). An extra account or an API-key account reports quota as unavailable rather than showing another account's numbers |
| `/agy-native status` | Process state and pooled session counts per account |
| `/agy-native accounts` | Configured accounts, providers and masked emails |
| `/agy-native add <id> [alias]` | Add an extra Antigravity account (`agy-<alias>`) |
| `/agy-native login <id>` | Sign in an extra account via `agy acp --login` |
| `/agy-native models [id]` | Models advertised by the account's `agy` process |
| `/agy-native reset [id\|all]` | Stop `agy` process(es) and clear pooled sessions |

## Compatibility

| Environment | Status |
|---|---|
| Antigravity CLI (`agy acp`) | Contract probe on `1.5.27`, baseline committed. Additive delta over `1.5.26`: `promptCapabilities.audio`, which this bridge does not consume |
| Gentle Shell (CLI and GPUI Desktop) | Last authenticated run: `0.1.0` on Windows 11 (RPC, native tools, thinking, Engram). `0.2.0` is covered by CI and by loading the exact tarball in isolated profiles, not by a new authenticated run |
| Pi Coding Agent (`>= 1.7.0`) | Last authenticated run: `0.1.0` on Windows 11 (`1.7.0`, thinking streaming, native tools). `0.2.0` is covered by CI and the isolated tarball load |
| OS and Node | Windows, Ubuntu and macOS in CI on Node 22 and 24 |
| `agy usage --json` | Measured free on `1.5.26` (`num_turns: 0`, `total_tokens: 0`). Not re-measured on `1.5.27`: the installed CLI answered `Eligibility check failed` for this account |
| Live qualification suite | Nine cases, `PI_AGY_QUALIFY=1`. None executed for `0.2.0`: no eligible account here. They are skipped, not approved |

Full empirical matrix, including which rows are live and which are simulated: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Troubleshooting

- **`agy` not found or not signed in:** confirm `agy --version` works in your shell, sign in with `agy`, and rerun `/agy-native doctor`.
- **Duplicate or conflicting `agy/*` models:** uninstall any other Antigravity bridge before loading this package.
- **HTTP 429 / quota exhausted:** `/agy-native quota` reads the default account's 5-hour and weekly buckets for Gemini versus Claude/GPT through `agy usage --json`, including the reset `agy` announced. Wait for that reset; a second account is a separate decision, not a fix for the limit.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** a model whose provider or API does not belong to that Antigravity account reached the bridge and was refused before anything ran. Use `/model` to pick a model from the current provider of that account (`agy` or `agy-<alias>`).
- **`Eligibility check failed`:** Antigravity refuses that Google account at the CLI level. The bridge surfaces it as a failed query and shows no numbers; verify the account in the Antigravity CLI first.
- **Stuck session after an interrupted turn:** `/agy-native reset` (or `reset all`) terminates background `agy` processes and clears pooled sessions.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): module boundaries, the `nothing parked` lifecycle, invariants and known gaps
- [SECURITY.md](SECURITY.md): threat model, credential isolation and permission boundaries
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified environments, evidence level and pending checks
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): upstream MIT licenses (`@timmyjl12/pi-agy-bridge`, `pi-claude-code`, `pi-antigravity-bridge`)

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
