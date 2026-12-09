# Compatibility Matrix

Empirical verification record for `@roddcode/pi-antigravity-native`. Simulated tests and live authenticated runs are explicitly separated.

## Verified environments

| Surface / Component | Version / Runtime | OS | Validation Level | Date | Reference |
|---|---|---|---|---|---|
| TypeScript build (`tsc --noEmit`) | TypeScript `5.9.3`, Node `22` / `24` | Windows, Linux, macOS | `ci` | 2026-12-07 | GitHub Actions run `47766446143` (6/6 pass) |
| Parser, native tool mapping, quota parser, status chip, doctor sanitization, prune throttle | Node `24.22.3` | Windows 11 (x64) | `unit` (candidate, local) | 2026-12-08 | `tests/tool-protocol.test.ts`, `tests/native-tools.test.ts`, `tests/quota.test.ts`, `tests/prune.test.ts` |
| Cross-process lock takeover & atomic writes | Node `22` / `24` | Windows, Linux, macOS | `unit` (concurrency) | 2026-12-07 | `tests/conversation-lock.test.ts` |
| ACP streaming (thinking, toolUse, abort, crash recovery, 429 quota, concurrent tabs, provider/account route refusal, quota isolation, identity unknown) | Node `24.22.3`, fake ACP server | Windows 11 (x64) | `integration` (candidate, simulated) | 2026-12-08 | `tests/acp-integration.test.ts`, `tests/acp-process.test.ts` |
| `agy acp` handshake (`initialize`, `session/new`, 20 models, 4 auth methods) | `agy 1.5.27` | Windows 11 (x64) | `contract-probe` (live, 0 tokens) | 2026-12-09 | `compat/baselines/agy-1.5.27.json` (`node compat/probe-cli.ts`) |
| `agy 1.5.27` capability delta | `promptCapabilities.audio` `false` -> `true` | Windows 11 (x64) | `contract-probe` | 2026-12-09 | Additive for this bridge: it reads `embeddedContext` and `image`, sends no audio, and no adapter path changed |
| `agy usage --json` (Gemini + Claude quota groups, answers at exhaustion) | `agy 1.5.26` | Windows 11 (x64) | `live-authenticated` (0 tokens, `num_turns: 0`) | 2026-12-08 | Measured against the same account: `SUCCESS` with `total_tokens: 0` while `agy --print /usage` returned `RESOURCE_EXHAUSTED` |
| Quota reported only for the addressable account | `agy 1.5.26` | Windows 11 (x64) | `contract-probe` + `unit` | 2026-12-08 | `agy usage --json --gemini-dir <dir>` fails with `flags provided but not defined`; `tests/quota.test.ts` |
| Gentle Shell CLI & Desktop (GPUI / `--mode rpc`) with Engram and native Pi tools | `gentle-pi 5.1.0`, `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` | 2026-12-07 | Active host session (`~/.gentle-shell/agent/settings.json`) |
| Standalone Pi Coding Agent (isolated unpacked tarball install) | `pi 1.7.0`, `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` | 2026-12-07 | Isolated `PI_CODING_AGENT_DIR` smoke test (`agy/gemini-4-neon`, thinking streaming, native `read` tool) |
| v0.1.1 tarball contents | npm CLI | Windows 11 (x64) | `packaging` (candidate, local) | 2026-12-08 | `npm pack` (60 entries) |
| v0.1.1 standalone Pi and Gentle Shell CLI installation | Pi RPC, Gentle Shell CLI launcher, separate temporary home per host | Windows 11 (x64) | `host-registration` (no inference) | 2026-12-08 | Both hosts installed the unpacked tarball and exposed `agy-native` via RPC `get_commands` |

## Pending verification

For `v0.1.1`: the POSIX process-group teardown is wired and unit-tested on Windows, but the real descendant kill on Linux and macOS is not executed locally; CI (`ubuntu-latest`, `macos-latest`, Node 22 & 24) must confirm it.

No authenticated `agy` turn was run for this candidate. The installed CLI moved to `1.5.27` while the release candidate was open, and `agy usage --json` now fails on this machine with `Eligibility check failed: Your current account is not eligible for Antigravity`, so the live quota path could not be re-measured here. The bridge surfaces that failure as a failed query and shows no numbers. Routing, quota isolation, source retirement and the turn budget are covered by simulated integration tests, and the protocol by the free contract probe.
