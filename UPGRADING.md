# Upgrading pi-agy-bridge (agy / SDK drift runbook)

`agy` ships often (three patch releases in one week of November 2026) and the
`google-antigravity` SDK ships about once a week. None of this needs a model
call or quota: the probes are free.

## Triggers

| Signal | What it means | Go to |
| --- | --- | --- |
| `/agy-bridge doctor`, or the one-time notice shown at the first request, says `untested` / `newer-untested` | a newer agy is installed than the matrix tested | §1, then §3 |
| doctor says `below-minimum`, `known-bad`, `protocol` or `not-agy` | the provider refused to start (it names the fix) | §1 → §4 |
| `npm run compat:probe` exits 1 or 2 | agy's flags/capabilities/models moved | §3 |
| `uv run --project compat/sdk-canary python compat/sdk-canary/canary.py --latest` exits 1 or 2 | the SDK harness contract moved | §5 |
| a contract test or replay fixture fails after an agy update | an ACP exchange changed shape | §4 |
| Windows/uv problems, missing `agy` | environment, not drift | §6 |

`npm run compat:probe` exit codes: `0` identical, `1` additive only (or no
baseline recorded yet), `2` breaking, `3` the probe could not run. The SDK
canary uses the same codes.

## 1. Free drift probe (no prompt, no quota)

```powershell
npm run compat:probe              # compare installed agy with compat/baselines/agy-<version>.json
npm run compat:probe -- --json    # machine-readable (status, breaking[], additive[])
npm run compat:probe -- --record  # write compat/baselines/agy-<version>.json
```

> **PowerShell:** it consumes the first `--`, so `npm run compat:probe -- --record` silently runs a plain check (and `-- --help` goes to npm). Quote the separator, `npm run compat:probe "--" --record`, or call the script directly: `node compat/probe-cli.ts --record`. The same applies to every `npm run compat:... -- <flag>` in this file; for the SDK canary use `uv run --project compat/sdk-canary python compat/sdk-canary/canary.py --record`.

The probe uses a temp cwd and `agy acp --gemini-dir <temp>`, so `~/.gemini` is
never written and your login is only used, not copied. It kills only the process
it spawned.

It also checks the **per-account token storage trigger** that extra accounts rely
on: one more `agy acp` on an empty temp gemini dir with `SSH_CONNECTION` set, one
`session/new` (answered "Authentication required", since the dir holds no login),
and agy's own log must say `Using file-based token storage`. The result is stored
as `fileTokenStorageTrigger` in the baseline; losing it is **breaking** drift.
If that happens, extra accounts stop with `pi-agy-bridge is unavailable: agy did
not switch to per-account token storage …` (they fail closed and never use the
default login). Find agy's new trigger (search the binary or changelog for
"file-based token storage"), change `FILE_STORAGE_ENV` in `src/accounts.ts` and
the probe's `fileStorageTrigger`, re-run `node --test tests/accounts.test.ts`,
then re-record.

## 2. Decide what the drift is

| Probe result | Meaning | Action |
| --- | --- | --- |
| `identical` | nothing changed | done |
| `additive` | new flags / capabilities / models / config values | review the list (for new models, also check what a real session accepts, see `tests/model-catalog.test.ts`), `-- --record`, add the version to `compat/matrix.json` (§4), commit both |
| `breaking` (removed flag, capability, config option or value, model id, auth method; changed protocolVersion or agent name) | the adapter may now be wrong | **stop**. Read `agy changelog`, adjust the adapter, add/re-record the replay fixture, run `node --test tests/features.test.ts tests/probe.test.ts`, and only then re-record baselines |
| `no baseline` | first run on a new major/minor | `-- --record` after reviewing the printed summary |

Never re-record a baseline to make a red probe green: it is the reviewed
"known good", not a snapshot of whatever happens to be installed.

## 3. Tests after an agy change

```powershell
node --test tests/features.test.ts tests/probe.test.ts
npm test                     # whole package (needs the other suites to exist)
npm run check                # tsc --noEmit
```

`features.test.ts` pins feature negotiation against the recorded 1.5.3
`initialize` result and its mutations. `model-catalog.test.ts` covers the
`session/new` catalog captured from agy 1.5.8, the catalog recorded in the
1.5.12 baseline and the live 1.5.16 catalog (renamed orchestrators, Gemini 4 Carbon), including per-model `xhigh`, models with no selectable reasoning
level, and that the session-wide `thought_level` option never leaks a level to a
model whose own variants do not list it. agy 1.5.17's live probe is identical to
the 1.5.16 catalog/contract and is recorded in `compat/baselines/agy-1.5.17.json`; 1.5.18 and 1.5.19 (2026-11-28) are identical as well and recorded. 1.5.21 (2026-12-01) is breaking for the catalog only: it retired `gemini-4-argon`, `gemini-3.8-flash` and `gpt-oss-120b-medium` (`session/set_config_option` answers -32602 `Unknown model ID`); `FALLBACK_DESCRIPTORS` must list only served models, which `model-catalog.test.ts` pins against the 1.5.21 catalog.
`probe.test.ts` pins parsers, diff
classification, baseline selection and CLI exit codes through injected
fixtures; these tests never spawn agy.

## 4. Add a version to the matrix

Edit `compat/matrix.json` (JSON, no rebuild needed):

- `agy.tested`: add the version once its probe diff is reviewed (keep the list
  short — the last two or three releases). The list may exceed that when an entry
  is an **anchor** rather than a recent release. `1.5.3` is the recorded handshake
  the feature negotiation and probe parser tests are built on, and `1.5.8`/`1.5.9`
  are live-verified with committed baselines: dropping any of them turns working
  installs into `older-untested` and tells the user to `agy update` for no reason.
  Trim older *releases* on the next refresh; never drop an anchor.
- `agy.minimum`: raise only when a lower version provably can no longer work
  (record why in the commit message; the refusal message is user-facing).
- `agy.knownBad`: `"1.5.2"` or `{ "version": "1.5.2", "reason": "ACP shutdown hang" }`.
- `acp.protocolVersion`: bump together with the adapter that speaks it.
- `sdk.tested`: the SDK releases whose fingerprint is committed.

### Standard quota rate (0.5.0)

After every agy update run `npm run live:free` (no quota): it fails if any session the bridge opens is logged `agentScript=true` (custom-agent billing, ~4x quota per token) or the bridge's strict tool settings are missing. If agy changes that log line or starts treating the default agent differently, re-run `.plan/agy-1.5.19-native-tools/evidence/scripts/agentscript-matrix.mjs` (free) to see which launch options are custom-agent sessions now.

### Native tool calls

`.plan/agy-1.5.19-native-tools/evidence/scripts/native-probe.mjs <model> <thought|none> [account]` (spends a little quota) prints every ACP frame of two prompts that invite a native tool call. After an agy update, check that a native call still arrives as `session/update` `tool_call` with `name` and `rawInput`; `Translator.nativeCall` depends on it, `src/native-tools.ts` maps agy's argument shapes (recorded on 1.5.20: `read_file{Path}`, `write_file{Path,Content}`, `edit_file{Path,Target,Replacement}`, `run_command{CommandLine}`), and `tests/stream.test.ts` / `tests/native-tools.test.ts` pin both through the fake agy (`nativeagy`, `nativetool`, `nativeharness`). `node tests/live/tool-use.mjs [model]` checks live that a model actually uses pi's tools.

## 5. SDK contract canary

```powershell
uv run --project compat/sdk-canary python compat/sdk-canary/canary.py
uv run --project compat/sdk-canary python compat/sdk-canary/canary.py --record
uv run --project compat/sdk-canary python compat/sdk-canary/canary.py --latest
```

First run creates `compat/sdk-canary/.venv` (the pinned `google-antigravity`
version is in `pyproject.toml`; `uv.lock` is committed and `.venv` is gitignored).
As of 2026-11-25, PyPI latest, the `v0.1.24` tag of
`google-antigravity/antigravity-sdk-python` and the recorded SDK baseline are all
`0.1.24`. 0.1.24 removed `InputConfig.use_interactions_api` (breaking for the
canary, not for the bridge: the bridge never imports the SDK) and added
`SubagentsConfig.disable_manage_subagents_tool` and the `ThinkingEffort` enum. Check both upstreams before assuming
one leads the other: a missing git tag is not a newer release. `--latest` needs
network (PyPI + uv); `--record` is deterministic. Additive: re-record, add to
`sdk.tested`. Breaking (removed/renumbered messages, fields or enums): the harness
family behind `agy` changed — check the affected call in the adapter, then
re-record after review.

## 6. Rollback

- **agy**: reinstall the previous release and pin it (keep the old version in
  `agy.tested`); the provider refuses only below `agy.minimum` or on a protocol
  mismatch, so a tested older release keeps working.
- **package**: `npm i -g @timmyjl12/pi-agy-bridge@<previous>` (or `pi` extension
  pin) and restore the previous `compat/baselines/*.json` and
  `compat/matrix.json` from git — never edit them in place to dodge a failure.
- **fixtures**: replay fixtures are recorded artifacts; revert them with the code
  that expects them.

## 7. Ground rules (non-negotiable)

- Never read, store, forward or replace Antigravity credentials, and never
  override agy's endpoint or user agent. The bridge is a client, not a proxy.
- Never change the user's `~/.gemini` (`settings.json`, `mcp_config.json`,
  agents, login). Per-session state travels in ACP parameters and a private
  staged directory.
- Kill only processes the bridge spawned (exact PID, tree kill); never by name.
- Re-recording is one documented command whose diff is reviewed before the
  baseline is committed.
