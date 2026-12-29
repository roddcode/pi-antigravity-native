<div align="center">
  <img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/banner.gif" width="1200" alt="Pi Antigravity Native: Gemini and Claude inside Pi and Gentle Shell">
</div>

<h1 align="center">Pi Antigravity Native</h1>

<p align="center"><b>Use your Google Antigravity subscription in Pi and Gentle Shell: Gemini, Claude and Nano Banana, no API key.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@roddcode/pi-antigravity-native"><img src="https://img.shields.io/npm/v/@roddcode/pi-antigravity-native?style=for-the-badge&labelColor=1A1218&color=F095C8" alt="npm version"></a>
  <a href="https://github.com/roddcode/pi-antigravity-native/actions"><img src="https://img.shields.io/github/actions/workflow/status/roddcode/pi-antigravity-native/ci.yml?branch=main&style=for-the-badge&labelColor=1A1218&color=F095C8&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-F095C8?style=for-the-badge&labelColor=1A1218" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#who-does-what">Who does what</a> ·
  <a href="#commands">Commands</a> ·
  <a href="docs/HOW-IT-WORKS.md">How it works</a>
</p>

<p align="center">English · <a href="README.es.md">Español</a></p>

Pi Antigravity Native is an extension for the [Pi](https://pi.dev) coding agent and
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell). It connects them to `agy`, Google's
official Antigravity CLI, so you can work with the models in your Google AI Pro, Ultra or free Antigravity plan.
You sign in with Google's own CLI, and your tools, approvals and history stay where they are.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/demo.webp" width="1200" alt="Gentle Shell session: Claude runs the conversation and calls generate_image, Nano Banana 3 paints a night desk with a glowing pi, a top hat, a rose and a mate, and Claude turns the picture into an animated theme with falling petals">

*Gentle Shell redecorating itself. **Claude** runs the session and writes the theme. **Nano Banana 3** paints the
picture when Claude asks for it. Real session, waits shortened, lighting retouched by hand.
[Take the theme](extras/gentle-night).*

## Install

To use your Antigravity subscription in Gentle Shell or Pi, first
[install Google's Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) and sign in:

```sh
agy login
```

Then add the extension to Pi:

```sh
pi install npm:@roddcode/pi-antigravity-native
```

Or to Gentle Shell:

```sh
gentle-shell install npm:@roddcode/pi-antigravity-native
```

Restart it, or run `/reload` if it was already open.

You need Node.js `>= 22.19.0`, `agy >= 1.5.1`, and Pi `>= 1.7.0` or Gentle Shell. Remove any other Antigravity
extension first: they use the same model names and conflict.

## Quickstart

```text
/agy-native setup    # checks agy, sign-in, models and quota
/model               # pick any agy/* model, for example agy/gemini-4-neon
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

## Who does what

| | Role |
|---|---|
| **The model you pick** (Gemini, Claude or any other in Pi) | Talks with you and decides the next step |
| **Pi or Gentle Shell** | Runs the tools, asks for approval and keeps the history |
| **`agy`, Google's CLI** | Holds your sign-in and serves the Antigravity models |
| **Nano Banana** | Draws, when your model calls `generate_image` |

That is why the demo shows Claude in the status bar: Claude cannot draw, so it asks Nano Banana for the picture.

## What you can do with it

**Work with Gemini or Claude as your main model.** Pi runs every tool call with its own approvals, cards
and hooks. Thinking streams live and pasted screenshots reach the model as images.

**Give your subagents an Antigravity model.** Keep your usual model in charge and assign an `agy/*` model
to the subagents that explore, write tests or review.

**Create and edit images from any model.** Turn it on with `/agy-native images on`. Your model writes the
request, Nano Banana draws it, and the file lands in your project without overwriting anything. Your model also
sees the result, so you can keep asking for changes.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/images.jpg" width="1200" alt="The same generated desk twice: at night with the lamp on, and edited to dawn with every object in the same place">

*Left: the generated image. Right: "Same desk at dawn. Soft pink sunrise through the window, lamp off."*

**Search the web from any model.** Turn it on with `/agy-native search on`. Google Search answers with links to
its sources.

Both tools are off by default because they spend Antigravity quota. One measured search used about 26,000
tokens. Images also have a separate limit that Antigravity does not publish; if one fails, the tool says
whether you hit a limit or Google had no free capacity. Subagents do not get these two tools.

## Why this extension

| | Evidence |
|---|---|
| **Fewer turns.** The model can use several tools at once | Reading four files took 2 turns and 4.2 s, against 5 turns and 9.1 s one at a time |
| **Less quota on Gemini tool work.** The conversation stays in cache | 70% less uncached input in one four-turn task: 40,309 tokens instead of 135,331 |
| **Your quota in sight.** Gentle Shell shows it in its own view; Pi shows it in the status bar and warns when 20% is left and when it runs out | Reading it spends no tokens, and each Google account has its own numbers |
| **Long tools can finish.** The model's turn ends before Pi runs a tool | A long test suite is never waiting inside the model's turn |
| **Your sign-in stays with Google's CLI** | The extension never reads, stores or sends your Google OAuth credentials |
| **Fast startup, shared discovery.** Heavy modules load only when you use Antigravity, and concurrent sessions share one handshake | Extension import in Gentle Shell dropped from 273 ms to 53-88 ms (`PI_TIMING=1`); 8 concurrent sessions on an empty cache start 1 `agy` process instead of 8 (0 when cached) |
| **Nothing else to install** | No runtime npm dependencies. CI runs on Windows, macOS and Linux |

Both measurements compare this extension with its own earlier versions, in one run on Windows with `agy 1.6.4`. The
[compatibility record](docs/COMPATIBILITY.md) has the conditions. New models appear by themselves, because `agy`
reports them. For the design behind this, read [how it works](docs/HOW-IT-WORKS.md).

## Commands

| Command | What it does |
|---|---|
| `/agy-native setup` | Checks the resolved `agy` binary, version, sign-in, models and quota without a model turn |
| `/agy-native quota [id\|all]` | Shows the 5-hour and weekly limits of one account or all of them |
| `/agy-native search [on\|off]` | Turns `google_search` on or off, or shows its state |
| `/agy-native images [on\|off]` | Turns `generate_image` on or off, or shows its state |
| `/agy-native doctor` | Prints a sanitized report for diagnosing problems |
| `/agy-native reset` | Stops `agy` and clears stuck sessions |
| `/agy-native` | Opens the accounts and settings menu |

<details>
<summary>Accounts and every other command</summary>

Each extra account registers its own provider, `agy-<alias>`, and reports its own quota. The extension
never switches accounts for you. An API-key account has no subscription quota; its key is stored in that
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
`agy` `1.6.1`, `1.6.4` and `1.6.5`, Pi `1.10.0` and Gentle Shell. The [compatibility record](docs/COMPATIBILITY.md)
lists what was tested on each version and what is still pending.

## Common questions

- **Which Antigravity plans work?** Any plan that lets you sign in to `agy`; you see the models Google gives that
  account. Today the free plan lists Gemini Helium and Hydrogen, while paid Google AI Pro and Ultra add Gemini Neon,
  Gemini Carbon and Claude. Google keeps the current list in [its plans page](https://antigravity.google/docs/plans/).
- **Does it use my subscription quota?** Yes. Models, searches and images spend the quota of the account you
  signed in with.
- **Does it spend more quota than using `agy` directly?** It can, mostly in short chats: a new conversation carries
  Pi's instructions and tool descriptions on top of `agy`'s own. Later turns continue the same `agy` session, so that
  text can come from the cache. In the four-turn Gemini task above, 93% to 94% of the prompt was cached from the second
  turn. There is no broad comparison with the plain CLI yet.
- **Does it have its own Google login?** No. You sign in through `agy`, which keeps the session. The extension does
  not extract its tokens or call Antigravity's servers by itself.
- **Do I need a Gemini API key?** No. You can set one for an account if you prefer to be billed by API.
- **Can I use several Google accounts?** Yes, each one is its own provider with its own quota. The
  extension never switches accounts for you.
- **Does Antigravity edit my files?** No. The extension never approves `agy`'s file or command requests (and
  cancels unmapped native orchestration tools and ignores tool-call examples inside Markdown code fences), so Pi
  runs the tools.

## Troubleshooting

Start with `/agy-native doctor`: it prints a report you can paste into an [issue](https://github.com/roddcode/pi-antigravity-native/issues), with emails and
your home folder masked.

<details>
<summary>Specific messages and what to do</summary>

- **`agy` not found or not signed in:** confirm `agy --version` works, sign in with `agy`, and rerun `/agy-native doctor`.
- **Duplicate or conflicting `agy/*` models:** uninstall any other Antigravity extension before loading this one.
- **HTTP 429 or quota exhausted:** `/agy-native quota` shows the 5-hour and
  weekly limits for Gemini and for Claude/GPT, with the reset time `agy` announced. Wait for that reset; a second account is a
  separate decision, not a fix for the limit.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** a model whose
  provider or API does not belong to that Antigravity account was refused before anything
  ran. Use `/model` to pick a model from the current provider (`agy` or `agy-<alias>`).
- **`Eligibility check failed`:** Antigravity refuses that Google account at the CLI
  level. The extension reports the failure and shows no numbers; verify the account
  in the Antigravity CLI first.
- **Stuck session after an interrupted turn:** `/agy-native reset` (or `reset all`)
  terminates background `agy` processes and clears pooled sessions.

</details>

## Terms of service

This project is not affiliated with or endorsed by Google. It runs the official `agy` CLI with your
existing sign-in and does not call Antigravity's OAuth endpoints. Section 6 of the
[Antigravity Additional Terms](https://antigravity.google/terms) covers use with third-party software,
and violations can lead to suspension of Antigravity access. Read them, and use only accounts you are
authorized to use.

## Documentation

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): every environment variable and its default
- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): ACP integration, quota, data plane and caching pointers
- [Cancelling early cost me the whole prompt cache](https://www.roddcode.com/en/writing/gemini-prompt-cache-cancelled-turn): why the first Gemini turn is allowed to finish, with the measurements
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified environments, evidence level and pending checks
- [ARCHITECTURE.md](ARCHITECTURE.md): module boundaries, the `nothing parked` lifecycle, invariants and known gaps
- [SECURITY.md](SECURITY.md): threat model, credential isolation and permission boundaries
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): third-party licenses

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
