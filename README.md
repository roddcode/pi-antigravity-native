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
| Slash-looking prompts stay in the data plane | Prompts matching `/^\s*\//` route as ACP `embeddedContext` `text/plain` resource blocks (`pi://user-message.txt`) with unchanged bytes (no zero-width characters, escaping or prefixes), verified live on `agy 1.6.4` warm `/usage` (`in=2,166`, `cacheRead=10,376`, `out=136`, not intercepted). When `embeddedContext` is false, prompts fall back verbatim to `text` blocks and `agy`'s own slash-command dispatch remains outside the bridge's control. |
| Quota without spending a turn | On the versions measured so far (`1.5.25`, `1.5.26`, `1.6.1` and `1.6.4`), `agy usage --json` runs no turn and reports the default Google account's 5-hour and weekly windows, answering even while the quota is exhausted. Gentle Shell shows them through `gentle-pi:usage-source/v1`; standalone Pi gets a status chip and warnings at 20% and 0%. |
| Failures you can report | A classified failure carries a stable `code` in `AssistantMessage.diagnostics`, beside the readable message, so a `/bug` report names what happened instead of quoting a sentence. |
| Several accounts | Extra accounts register their own providers (`agy-<alias>`), so a model list can span accounts. |
| Cross-platform lifecycle | Zero direct runtime npm dependencies; the only peers are the Pi packages the host already provides. Process trees, atomic writes and PID-checked conversation locks are implemented against Node 22+ built-ins, `taskkill /T` on Windows and process groups on POSIX. |

Two things it deliberately does not do: it never reads, stores or transmits the Google OAuth credentials of your sign-in, and it never shows one account's quota under another account's name. In the explicit API-key mode the key you configure is stored in that account's own directory and is never logged. An extra account or an API-key account reports quota as unavailable, because `agy usage` cannot address it.

## How the ACP integration works

Pi keeps the agent loop, tools, approvals, history and extensions. The extension registers an `agy` provider and talks to Google's official `agy acp` process over ACP (JSON-RPC 2.0 on stdio); `agy` is only the model backend. Models and reasoning levels come from the ACP handshake (`initialize` and `session/new`) instead of a bundled catalog, so a release that reports Gemini Helium or different levels is usable without a bridge change. A warm session is reused only while Pi's transcript extends the prefix `agy` already holds; a persisted session reattaches with `session/resume` without replaying history; and when a forked Pi session needs the same context, the bridge copies an idle matching `agy` session with `session/fork` if the handshake advertises it. Tool calls use a visible-text protocol that accepts bare-tag envelopes and repaired JSON; a reply that claims tool work after a tool result without making a call, after at least `PI_AGY_PHANTOM_TOKENS` hidden reasoning tokens (32,000 by default), is flagged and nudged once, and a reasoning-only or empty reply gets one bounded same-session recovery. Quota comes from the free `agy usage --json` command for the default Google sign-in account; `/usage` over ACP returns human-readable text, so it is not parsed. The runtime conditions are part of this model: `agy` must be installed and signed in, sessions run in its default-agent mode, the extension never reads, stores or forwards the Google OAuth credentials, and media support stops at what Pi's message types can carry (text and images today). `agy`'s shared local server (`agy server`) serves the interactive CLI and Agent View; `agy acp` has no attach flag, so the bridge keeps its own single-process session pool.

**Prompt caching (measured on `agy 1.6.4`).** Caching belongs to the upstream provider; the adapter preserves the prefix it sends. On a 178,084-character corpus with `gemini-4-neon` (Windows 11 x64, 2026-12-24), the cold turn reported `in=69,418`, `cacheRead=66,886` (`replayParts=2`); the warm continuation reported `in=2,153`, `cacheRead=67,371` (~96.9% cached); warm `toolUse` and `toolResult` turns reported `in=2,150/2,153`, `cacheRead=67,475/67,576`; and a warm continuation on a short ~12.5k-token corpus reported `in=2,182`, `cacheRead=10,358` (~82.6% cached). These are input-token measurements from `agy`, not a promise of total cost or latency reductions. `session/fork` served the first forked turn uncached (`in=69,612`, `cacheRead=0`); `session/resume` continuity is verified in live qualification, but cache behavior across a process restart was not separately isolated.

**Terms of Service.** This project is not affiliated with or endorsed by Google. It uses the official `agy` CLI and its own `acp` server with the user's existing sign-in; it does not call consumer Antigravity OAuth endpoints directly. Section 6 of the Google Antigravity Additional Terms of Service restricts third-party software, tools or harnesses from accessing consumer Antigravity OAuth endpoints, and Google has suspended consumer accounts for violations. Use this extension only with accounts and services you are authorized to use, and review the official terms before relying on it in a managed or enterprise environment.

## Quickstart

1. `/agy-native doctor` checks the `agy` handshake, host detection and advertised models, and reports live `gentle-pi:usage-source/v1` registration health (`hydrated`, `activeSources`) plus the sanitized last ACP turn error.
2. `/agy-native quota` reads the default account's 5-hour and weekly limits through `agy usage --json`, which spent no turn in the versions measured.
3. `/model` lists the `agy/*` Gemini and Claude models.

Sessions run with `agy`'s default agent (`agentScript=false`), so they cost what the CLI charges for a normal session.

## Commands

| Command | Purpose |
|---|---|
| `/agy-native` | Accounts and settings menu (TUI) or status summary (RPC/headless) |
| `/agy-native doctor [id]` | Sanitized host, transport, handshake, compatibility and model report, including live `gentle-pi:usage-source/v1` registration health (`hydrated`, `activeSources`) and the sanitized last ACP turn error |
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
| Antigravity CLI (`agy acp`) | Tested on `1.6.1` (baseline committed, `compat/baselines/agy-1.6.1.json`) and `1.6.4` (2026-12-24, Windows 11 x64; `node compat/probe-cli.ts` exit 0, identical to the `1.6.1` baseline): 23 session models including Gemini Helium levels, 3 auth methods, `sessionCapabilities.fork/resume/load/list/close`, `_meta.antigravity.turnUsage` |
| Gentle Shell (CLI and GPUI Desktop) | CLI `5.3.0` and Gentle Shell GPUI `0.1.37` passed host smoke with the published `0.3.0` tarball (2026-12-20, Windows 11, `agy 1.6.1`; Herdr `0.1.21` and Gentle Shell Desktop assets installed on the host): `agy-native` registration, eight discovered agy models including Gemini Helium, model/thinking selection (`gemini-4-neon` low and `gemini-helium` high), live `read` tool, streaming, agy quota source, continuity and abort. A separate Herdr-layout UI session was not run; the last full authenticated Herdr session was `0.1.0` |
| Published npm package | `@roddcode/pi-antigravity-native@0.3.1` is `latest` on npm (2026-12-25): 65 entries, 0 runtime dependencies (218.9 kB packed / 910.7 kB unpacked); registry `dist.shasum` `e0441fff0ed79c1203176b7bcdc604cf16e53b31` and `dist.integrity` `sha512-jSOz624fC9vBJkpxuRLiSfyX0qhHneaChA69ExlmCMf9c+WBPIjcVBhDZNP/yuSAJxXZZbnrOJqca1JN5YwiIg==` match local `npm pack` on merge commit `22aabb0`. An isolated Pi public install resolved the registry tarball with the exact `integrity`, exposed `agy-native` and discovered the same eight agy models including `gemini-helium` |
| Pi Coding Agent (`>= 1.7.0`) | Standalone Pi `1.10.0` passed an isolated unpacked-tarball host smoke (2026-12-20, Windows 11, `agy 1.6.1`, RPC): registration, eight discovered models including Gemini Helium, thinking selection, live `read` tool, streaming, continuity and abort. An isolated `0.3.1` tarball smoke (`1fece7d`, 2026-12-25, Windows 11 x64, `agy 1.6.4`, fresh temp project and isolated `--agent-dir`) registered `agy-native`, discovered the 8 agy models including Gemini Helium, and a real turn on `gemini-4-neon` returned `SMOKE_031` (`stopReason: "stop"`, `error: null`). The last authenticated interactive host session was `0.1.0` on `1.7.0` |
| OS and Node | Windows, Ubuntu and macOS in CI on Node 22 and 24 |
| `agy usage --json` | Measured free on `1.5.26`, `1.6.1` and `1.6.4` (`num_turns: 0`, `total_tokens: 0`; 2026-12-24 run on `1.6.4` took ~3.8s and reported `Gemini Models` and `Claude and GPT models`) |
| Live qualification suite | Nine cases, `PI_AGY_QUALIFY=1`: 9/9 passed on `agy 1.6.4` (2026-12-24/25, 120.0 s on `67090b8` and 77.6 s on `806c664`, Windows 11 x64) and on `agy 1.6.1` (2026-12-20, 85.8 s, Windows 11, published 0.3.0 runtime tree) |

Full empirical matrix, including which rows are live and which are simulated: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md). npm tarballs are immutable, so this repository carries the post-publish `0.3.1` evidence recorded in `docs/COMPATIBILITY.md`.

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
