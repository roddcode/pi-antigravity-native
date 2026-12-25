<div align="center">
  <img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/banner.gif" width="1200" alt="Pi Antigravity Native: Gemini and Claude inside Pi and Gentle Shell">
</div>

<h1 align="center">Pi Antigravity Native</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@roddcode/pi-antigravity-native"><img src="https://img.shields.io/npm/v/@roddcode/pi-antigravity-native?style=for-the-badge&labelColor=1A1218&color=F095C8" alt="npm version"></a>
  <a href="https://github.com/roddcode/pi-antigravity-native/actions"><img src="https://img.shields.io/github/actions/workflow/status/roddcode/pi-antigravity-native/ci.yml?branch=main&style=for-the-badge&labelColor=1A1218&color=F095C8&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-F095C8?style=for-the-badge&labelColor=1A1218" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#commands">Commands</a> ·
  <a href="docs/HOW-IT-WORKS.md">How it works</a>
</p>

<p align="center">English · <a href="README.es.md">Español</a></p>

Use Gemini and Claude from your Google Antigravity sign-in inside
[Pi Coding Agent](https://pi.dev) and [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell),
through Google's official `agy acp` server. Pi keeps the agent loop, tools, approvals,
history and extensions; `agy` is the model backend.

## Install

```sh
pi install npm:@roddcode/pi-antigravity-native
# Gentle Shell
gentle-shell install npm:@roddcode/pi-antigravity-native
```

Requires Node.js `>= 22.19.0`, a signed-in Antigravity CLI (`agy >= 1.5.1`), and Pi `>= 1.7.0` or Gentle Shell.
Do not load another Antigravity bridge at the same time: provider IDs (`agy/*`) collide.

## Quickstart

```text
/agy-native setup    # checks agy, sign-in, models and quota
/model               # pick any agy/* model
```

Then prompt as usual. Setup spends no model turn and, if something is missing, stops
and tells you what to do next. Sessions use `agy`'s default agent and cost what the CLI
charges for a normal session.

## What you get

- **Your tools stay yours.** Pi runs every tool call with its own approvals, cards and
  hooks. No turn is held open while a tool runs, so MCP's 180-second limit does not apply.
- **Streamed thinking and real images.** Reasoning folds like any other Pi provider, and
  pasted screenshots reach the model as images.
- **Quota at a glance.** Gentle Shell shows the 5-hour and weekly limits in its own usage
  view; standalone Pi gets a status chip with warnings at 20% and 0%. Reading them spends no
  model turn on the `agy` versions measured.
- **New models without an update.** Models and thinking levels come from `agy` itself.
- **Optional web search for any model.** `/agy-native search on` exposes a `google_search` tool answered by `agy`'s native `search_web` through the same default account. It is off by default because each call spends Antigravity quota, and its results are untrusted web content returned with source links.
- **Several accounts.** Each extra account gets its own provider (`agy-<alias>`). Quota is
  available for the default Google account only.
- **Errors you can report.** Failures carry a stable code, and `/agy-native doctor` prints a
  sanitized report.
- **Credentials stay with `agy`.** The extension never reads, stores or transmits your
  Google OAuth credentials. In API-key mode, the key is stored in that account's own
  directory and never logged.
- **No runtime npm dependencies.** Windows, macOS and Linux run in CI.

How each part works: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Run subagents on Gemini

Subagent sessions inherit the `agy/*` providers of the session that starts them. Keep your
usual model as the main agent and assign an `agy/*` model to the subagents that explore,
write tests or review. In-process subagent children skip this extension's registration
(`PI_SUBAGENT_CHILD`), so `google_search` is registered by the parent session only.

## Commands

| Command | Purpose |
|---|---|
| `/agy-native` | Accounts and settings menu in TUI; status summary in RPC/headless |
| `/agy-native setup` | Guided first run for the default account: `agy`, sign-in, models, quota; no model turn |
| `/agy-native search [on\|off]` | Enable or disable `google_search` (off by default; each search spends Antigravity quota); without an argument prints its state |
| `/agy-native menu` / `status` / `accounts` | Overlay; process, sessions and sign-in state; accounts, providers and masked emails |
| `/agy-native add <id> [alias]` / `login <id>` | Add an account (`agy-<alias>`); sign an extra account in through `agy acp --login` |
| `/agy-native apikey <id>` / `use-agy-login <id>` | Set or clear a Gemini API key (interactive UI only); return to the `agy` Google login |
| `/agy-native alias <id> [alias]` / `email <id> [email]` | Set or clear the alias (`agy-<alias>`); set or clear the expected Google account |
| `/agy-native enable <id>` / `disable <id>` | Register an account again; hide its models and stop its process |
| `/agy-native remove <id>` | Forget an account (asks before deleting its saved login) |
| `/agy-native check [id]` / `models [id]` | Start once and list models (no quota); list the models an account offers |
| `/agy-native reset [id\|all]` | Stop `agy` process(es) and clear pooled sessions |
| `/agy-native doctor [id]` | Sanitized handshake, host, compatibility, model, usage-source health and last ACP turn error report |
| `/agy-native quota [id]` | 5-hour and weekly limits for the default account from `agy usage --json` (no turn) |
| `/agy-native help` | Show the command list |

## Compatibility

Tested in CI on Windows, Linux and macOS with Node 22 and 24. Live evidence includes
`agy` `1.6.1` and `1.6.4`, Pi `1.10.0`, Gentle Shell CLI `5.3.0` and Gentle Shell GPUI `0.1.37`.
The full empirical matrix, caching measurements, upstream sync record and remaining
limits are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md); integration details are in
[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Troubleshooting

- **`agy` not found or not signed in:** confirm `agy --version` works, sign in with `agy`, and rerun `/agy-native doctor`.
- **Duplicate or conflicting `agy/*` models:** uninstall any other Antigravity bridge before loading this package.
- **HTTP 429 or quota exhausted:** `/agy-native quota` reads the default account's
  5-hour and weekly buckets for Gemini versus Claude/GPT through `agy usage --json`,
  including the reset `agy` announced. Wait for that reset; a second account is a
  separate decision, not a fix for the limit.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** a model whose
  provider or API does not belong to that Antigravity account was refused before anything
  ran. Use `/model` to pick a model from the current provider (`agy` or `agy-<alias>`).
- **`Eligibility check failed`:** Antigravity refuses that Google account at the CLI
  level. The bridge surfaces a failed query and shows no numbers; verify the account
  in the Antigravity CLI first.
- **Stuck session after an interrupted turn:** `/agy-native reset` (or `reset all`)
  terminates background `agy` processes and clears pooled sessions.

## Terms of service

Not affiliated with or endorsed by Google. This project uses the official `agy` CLI
and its own `acp` server with the user's existing sign-in; it does not call consumer
Antigravity OAuth endpoints directly. Section 6 of the Google Antigravity Additional
Terms of Service restricts third-party software, tools or harnesses from accessing
consumer Antigravity OAuth endpoints, and Google has suspended consumer accounts for
violations. Use this extension only with accounts and services you are authorized to
use, and review the official terms before relying on it in a managed or enterprise environment.

## Documentation

- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): ACP integration, quota, data plane and caching pointers
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified environments, evidence level and pending checks
- [ARCHITECTURE.md](ARCHITECTURE.md): module boundaries, the `nothing parked` lifecycle, invariants and known gaps
- [SECURITY.md](SECURITY.md): threat model, credential isolation and permission boundaries
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): upstream MIT licenses (`@timmyjl12/pi-agy-bridge`, `pi-claude-code`, `pi-antigravity-bridge`)

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
