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

**Use Gemini, Claude and Nano Banana in [Pi](https://pi.dev) and
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) with your Google Antigravity
sign-in.** This extension connects them to `agy acp`, the server in Google's official Antigravity CLI.
Pi keeps the agent loop, tools, approvals and history. No API key is needed.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/demo.webp" width="1200" alt="In Gentle Shell, Claude asks Nano Banana to paint a gentleman's desk with a glowing pi, a top hat, a rose and a mate; then it turns the picture into an animated Gentle Shell theme with falling petals">

*Gentle Shell redecorating itself. Claude runs the session, Nano Banana paints the wallpaper, and Claude turns
it into an animated theme. Real session with the waits shortened and the lighting retouched by hand.*

*Want the desk? [Take the theme](extras/gentle-night): copy its two files into Gentle Shell Desktop's `themes` folder.*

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

Setup spends no model turn. If something is missing, it stops and tells you what to do next.

Then try one of these:

```text
Read package.json, README.md and the main entry file, then explain how this project starts.
```

```text
Run the tests, fix the first failure and run them again.
```

For images, turn the tool on once with `/agy-native images on`:

```text
Paint a 16:9 wallpaper for my shell: a quiet desk at night with a glowing pink π. Save it as night.
```

## What you can do with it

**Work with Gemini or Claude as your main model.** Pi runs every tool call with its own approvals, cards
and hooks. Thinking streams live and pasted screenshots reach the model as images.

**Give your subagents an Antigravity model.** Keep your usual model in charge and assign an `agy/*` model
to the subagents that explore, write tests or review.

**Create and edit images from any model.** `/agy-native images on` adds a `generate_image` tool. Nano
Banana draws the image, the file is saved in your project, and your active model sees the result, even
when that model is not from Antigravity. It never overwrites a file.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/images.jpg" width="1200" alt="The same generated desk twice: at night with the lamp on, and edited to dawn with every object in the same place">

*Left: the generated image. Right: "Same desk at dawn. Soft pink sunrise through the window, lamp off."*

**Search the web from any model.** `/agy-native search on` adds a `google_search` tool that answers with
source links.

Both tools are off by default because they spend Antigravity quota. One measured search used about 26,000
tokens. Images also have a separate limit that Antigravity does not publish; if one fails, the tool says
whether you hit a limit or Google had no free capacity. Subagents do not get these two tools.

## Why this bridge

| What you get | Measured or checked |
|---|---|
| **Fewer turns.** Models can call several tools in one reply | Reading four files with Claude: 5 turns and 9.1 s before, 2 turns and 4.2 s now |
| **Less quota on Gemini tool work.** The prompt stays in cache from the second turn | Same four-turn task: uncached input went from 135,331 to 40,309 tokens |
| **Quota where you work.** Gentle Shell shows it natively; Pi gets a status chip and warnings at 20% and 0% | Reading it spends no tokens. Each Google account shows its own numbers |
| **Long tools can finish.** The model turn ends before Pi runs a tool | MCP's 180-second limit does not apply to your test suite |
| **Your sign-in stays in `agy`.** | The extension never reads, stores or sends your Google OAuth credentials |
| **Nothing extra to install.** | No runtime npm dependencies. Tests run on Windows, macOS and Linux |

Dates, versions and test conditions are in the [compatibility record](docs/COMPATIBILITY.md). New models
and thinking levels appear by themselves, because `agy` reports them.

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

## Common questions

- **Does it use my Antigravity plan?** Yes. Models, searches and images spend the quota of the account you
  signed in with. Sessions use `agy`'s default agent and cost what the CLI charges for a normal session.
- **Do I need a Gemini API key?** No. You can set one for an account if you prefer to be billed by API.
- **Can I use several Google accounts?** Yes, each one is its own provider with its own quota. The bridge
  never switches accounts for you.
- **Does Antigravity edit my files?** No. The bridge rejects `agy`'s own file and command requests, and Pi
  runs the tools.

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

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): every environment variable and its default
- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): ACP integration, quota, data plane and caching pointers
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified environments, evidence level and pending checks
- [ARCHITECTURE.md](ARCHITECTURE.md): module boundaries, the `nothing parked` lifecycle, invariants and known gaps
- [SECURITY.md](SECURITY.md): threat model, credential isolation and permission boundaries
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): third-party licenses

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
