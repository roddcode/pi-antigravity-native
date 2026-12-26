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

**Run Gemini and Claude from your Antigravity sign-in in [Pi](https://pi.dev) and
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell).** Pi keeps the agent loop,
tools, approvals and history. Google's official `agy acp` serves the models.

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

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/demo.gif" width="994" alt="Gentle Shell session: setup passes, then Gemini runs the tests, fixes the bug and runs them again while the quota updates in the status bar">

*A real Gentle Shell session with `gemini-4-neon`, sped up and with pauses trimmed.*

## Four ways to use it

**As your main model.** Pick an `agy/*` model and work as usual. Pi runs every tool call with its
own approvals, cards and hooks. Thinking streams live and pasted screenshots reach the model as images.

**For your subagents.** Keep your usual model in charge and assign an `agy/*` model to the subagents
that explore, write tests or review. They inherit the providers of the session that starts them.

**As web search for any model.** Run `/agy-native search on` and whichever model you are using gets
a `google_search` tool that answers with source links. It is off by default: each search spends
Antigravity quota, about 26,000 tokens in one measured search. Subagents do not get this tool.

**As an image maker for any model.** Run `/agy-native images on` and ask for an image, or for a change to
one you already have. Antigravity's Nano Banana makes it, the file is saved in your project and your model
sees the result. It never overwrites a file.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/images.jpg" width="600" alt="Two generated fox icons with the same drawing: the original in orange and the edited one in blue">

*Left: "App icon of a friendly orange fox head". Right: "Make the fox blue and keep everything else identical".
Each took about 40 seconds.*

This tool is also off by default. Antigravity limits images separately, does not publish that limit, and
sometimes has no free capacity; the tool tells you which of the two happened.

## Why this bridge

- **Quota where you work.** Gentle Shell shows your 5-hour and weekly limits in its own usage view.
  Pi shows a status chip and warns at 20% and 0%. Each Google account shows its own numbers.
- **Long tools can finish.** The bridge ends the model turn before Pi runs a tool, so a long test
  suite is not cut off by MCP's 180-second limit.
- **Several tools at once.** Models can read files or start subagents in parallel. Reading four files
  took two turns instead of five in our test.
- **Less quota on Gemini tool work.** Sessions keep their prompt in cache from the second turn. In one
  four-turn task, that cut uncached input from 135,331 to 40,309 tokens.
- **New models show up by themselves.** Models and thinking levels come from `agy`.
- **Your sign-in stays in `agy`.** The extension never reads, stores or transmits your Google OAuth
  credentials.
- **Problems you can report.** Failures carry a stable code, and `/agy-native doctor` prints a
  sanitized report.
- **No runtime npm dependencies.** The test suite runs on Windows, macOS and Linux.

Want the details? Read [how it works](docs/HOW-IT-WORKS.md).

## Commands

| Command | What it does |
|---|---|
| `/agy-native setup` | Checks `agy`, sign-in, models and quota without a model turn |
| `/agy-native quota [id\|all]` | Shows the 5-hour and weekly limits of one account or all of them |
| `/agy-native search [on\|off]` | Turns `google_search` on or off, or shows its state |
| `/agy-native images [on\|off]` | Turns `generate_image` on or off, or shows its state |
| `/agy-native doctor` | Prints a sanitized report for diagnosing problems |
| `/agy-native reset` | Stops `agy` and clears stuck sessions |
| `/agy-native` | Opens the accounts and settings menu |

<details>
<summary>Accounts and every other command</summary>

Each extra account registers its own provider, `agy-<alias>`, and reports its own quota. The bridge never
switches accounts for you. An API-key account has no subscription quota; its key is stored in that
account's own directory and never logged.

| Command | What it does |
|---|---|
| `/agy-native accounts` | Lists accounts, providers and masked emails |
| `/agy-native add <id> [alias]` | Adds an account |
| `/agy-native login <id>` | Signs in an extra account |
| `/agy-native apikey <id>` | Sets or clears a Gemini API key, in the interactive UI only |
| `/agy-native use-agy-login <id>` | Returns to the Google sign-in |
| `/agy-native alias <id> [alias]` | Sets or clears the alias |
| `/agy-native email <id> [email]` | Sets or clears the expected Google account |
| `/agy-native enable <id>` / `disable <id>` | Shows or hides an account's models |
| `/agy-native remove <id>` | Forgets an account and asks before deleting its saved login |
| `/agy-native check [id]` / `models [id]` | Starts an account once, or lists its models |
| `/agy-native status` | Shows process, session and sign-in state |
| `/agy-native menu` / `help` | Opens the menu, or lists the commands |

`doctor`, `quota` and `reset` also accept an account ID.

</details>

## Compatibility

Windows, Linux and macOS run in CI on Node 22 and 24. Live testing so far has been on Windows 11, with
`agy` `1.6.1` and `1.6.4`, Pi `1.10.0` and Gentle Shell. The [compatibility record](docs/COMPATIBILITY.md)
lists what was tested on each version and what is still pending.

## Troubleshooting

- **`agy` not found or not signed in:** confirm `agy --version` works, sign in with `agy`, and rerun `/agy-native doctor`.
- **Duplicate or conflicting `agy/*` models:** uninstall any other Antigravity bridge before loading this package.
- **HTTP 429 or quota exhausted:** `/agy-native quota` shows the 5-hour and
  weekly limits for Gemini and for Claude/GPT, with the reset time `agy` announced. Wait for that reset; a second account is a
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

This project is not affiliated with or endorsed by Google. It runs the official `agy` CLI with your
existing sign-in and does not call Antigravity's OAuth endpoints. Section 6 of the
[Antigravity Additional Terms](https://antigravity.google/terms) covers use with third-party software,
and violations can lead to suspension of Antigravity access. Read them, and use only accounts you are
authorized to use.

## Documentation

- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): ACP integration, quota, data plane and caching pointers
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified environments, evidence level and pending checks
- [ARCHITECTURE.md](ARCHITECTURE.md): module boundaries, the `nothing parked` lifecycle, invariants and known gaps
- [SECURITY.md](SECURITY.md): threat model, credential isolation and permission boundaries
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): third-party licenses

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
