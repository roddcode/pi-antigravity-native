# Compatibility Matrix

Empirical verification record for `@roddcode/pi-antigravity-native`. Simulated tests and live authenticated runs are explicitly separated, and every live row names the version it was measured on.

## Verified environments

| Surface / Component | Version / Runtime | OS | Validation Level | Date | Reference |
|---|---|---|---|---|---|
| TypeScript build (`tsc --noEmit`) | TypeScript `5.9.3`, Node `22` / `24` | Windows, Linux, macOS | `ci` | 2026-12-12 | The six-job run of the released commit is linked in the `v0.2.0` release notes; the run for an earlier candidate was `48927425617` (6/6) |
| Parser, native tool mapping, quota parser, status chip, doctor report (`sign-in` line, sanitized handshake failure and `agy` stderr tail), prune throttle | Node `24.22.3` | Windows 11 (x64) | `unit` (candidate, local) | 2026-12-11 | `tests/tool-protocol.test.ts`, `tests/native-tools.test.ts`, `tests/quota.test.ts`, `tests/doctor.test.ts`, `tests/prune.test.ts` |
| Cross-process lock takeover & atomic writes | Node `22` / `24` | Windows, Linux, macOS | `unit` (concurrency) | 2026-12-07 | `tests/conversation-lock.test.ts` |
| ACP streaming (thinking, toolUse, abort, crash recovery, 429 quota, concurrent tabs, provider/account route refusal, quota isolation, identity unknown) | Node `24.22.3`, fake ACP server | Windows 11 (x64) | `integration` (candidate, simulated) | 2026-12-08 | `tests/acp-integration.test.ts`, `tests/acp-process.test.ts` |
| Conformance with the host contracts Gentle Shell consumes: `gentle-pi:usage-source/v1` descriptor shape, refresh and degradation when `agy usage --json` changes shape; Pi stream event sequence; fallback model identity | `gentle-pi 5.1.0` contract read from the installed host (`lib/shell-usage.ts`, `docs/gentle-shell.md`), `pi-ai 1.8.0` event types, `agy 1.5.26`/`1.5.27` `usage --json` payload shape | Windows 11 (x64), Node `24.22.3` | `conformance` (candidate, simulated, 0 tokens) | 2026-12-11 | `tests/gentle-conformance.test.ts` (fake ACP peer, fake free `agy usage`) |
| `agy acp` handshake (`initialize`, `session/new`, 20 models, 4 auth methods) | `agy 1.5.27` | Windows 11 (x64) | `contract-probe` (live, 0 tokens) | 2026-12-09 | `compat/baselines/agy-1.5.27.json` (`node compat/probe-cli.ts`) |
| `agy 1.5.27` capability delta | `promptCapabilities.audio` `false` -> `true` | Windows 11 (x64) | `contract-probe` | 2026-12-09 | Additive for this bridge: it reads `embeddedContext` and `image`, sends no audio, and no adapter path changed |
| `agy usage --json` (Gemini + Claude quota groups, answers at exhaustion) | `agy 1.5.26` | Windows 11 (x64) | `live-authenticated` (0 tokens, `num_turns: 0`) | 2026-12-08 | Measured against the same account: `SUCCESS` with `total_tokens: 0` while `agy --print /usage` returned `RESOURCE_EXHAUSTED` |
| Quota reported only for the addressable account | `agy 1.5.26` | Windows 11 (x64) | `contract-probe` + `unit` | 2026-12-08 | `agy usage --json --gemini-dir <dir>` fails with `flags provided but not defined`; `tests/quota.test.ts` |
| Gentle Shell CLI & Desktop (GPUI / `--mode rpc`) with Engram and native Pi tools | `gentle-pi 5.1.0`, `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` (**0.1.0 only**) | 2026-12-07 | Active host session (`~/.gentle-shell/agent/settings.json`); predates `v0.1.1` |
| Standalone Pi Coding Agent (isolated unpacked tarball install) | `pi 1.7.0`, `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` (**0.1.0 only**) | 2026-12-07 | Isolated `PI_CODING_AGENT_DIR` smoke test (`agy/gemini-4-neon`, thinking streaming, native `read` tool); predates `v0.1.1` |
| v0.1.1 tarball contents | npm CLI | Windows 11 (x64) | `packaging` (candidate, local) | 2026-12-08 | `npm pack` (60 entries) |
| v0.1.1 standalone Pi and Gentle Shell CLI installation | Pi RPC, Gentle Shell CLI launcher, separate temporary home per host | Windows 11 (x64) | `host-registration` (no inference) | 2026-12-08 | Both hosts installed the unpacked tarball and exposed `agy-native` via RPC `get_commands` |
| v0.2.0 tarball contents | npm CLI, 62 entries | Windows 11 (x64) | `packaging` (candidate, local) | 2026-12-12 | `npm pack`; no `tests/`, `odd/`, backlog or roadmap path inside |
| v0.2.0 clean npm install | fresh temp project, `npm install <tarball>` | Windows 11 (x64) | `host-load` (no inference) | 2026-12-12 | Extension entry loaded through the same jiti loader Pi uses; diagnostics and the outbound frame guard present in the installed tree |
| Persisted resume across a process restart | fake ACP with agy's SQLite conversation store | Windows 11 (x64) | `integration` (simulated) | 2026-12-12 | `tests/acp-integration.test.ts`: reattach via `session/resume` after `SIGKILL`, model and thinking level reapplied; a stale record forces a clean replay |
| Gentle host contracts | `gentle-pi 5.1.0`, `pi-ai 1.8.0` | Windows 11 (x64) | `conformance` (simulated) | 2026-12-12 | `tests/gentle-conformance.test.ts`: usage-source shape and refresh, event order, malformed quota degradation, fallback identity |
| Live qualification suite | real `agy` required, `PI_AGY_QUALIFY=1` | n/a | `live-authenticated` (**none passed**) | 2026-12-12 | Nine cases in `tests/live-qualification.test.ts` are skipped without the gate; no case has been executed |

## Pending verification

For `v0.2.0`: the definitive CI run is the one attached to the released commit, linked in the release notes; this document cannot name its own commit without a circular reference. The hosted jobs include the real POSIX descendant teardown that cannot run on this Windows machine. Rows labelled `0.2.0` describe this release; the `live-authenticated` rows stay historical and belong to `0.1.0`.

No authenticated `agy` turn was run for `v0.1.1` or `v0.2.0`. `agy usage --json` answers `Eligibility check failed: Your current account is not eligible for Antigravity` on this machine, so the live quota path and the nine live qualification cases could not be measured. They are skipped, not approved. Routing, quota isolation, source retirement, the turn budget, history divergence, resume across a restart and the Gentle contracts are covered by simulated tests, and the protocol by the free contract probe.

The conformance row is simulated on purpose: it proves what the bridge emits on the host contracts (`gentle-pi:usage-source/v1`, Pi's stream events, provider and api ids) against a fake ACP peer and a fake free `agy usage`, with no live `agy`, no credentials and no token spend. It does not re-measure a live Gentle Shell session on this release; the `live-authenticated` Gentle Shell row above still belongs to `0.1.0`.

For `0.2.0` the integrity procedure is the same one used for `0.1.1`: `npm pack --json` of the candidate commit records `shasum` (SHA-1, 40 hex characters) and `integrity` (SHA-512, base64), and those two values must match what the registry reports after publication. `dist.shasum` is SHA-1; it is not a SHA-256 digest.
