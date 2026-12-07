# Compatibility Matrix

Empirical verification record for `@roddcode/pi-antigravity-native`. Simulated tests and live authenticated runs are explicitly separated.

## Verified environments

| Surface / Component | Version / Runtime | OS | Validation Level | Date | Reference |
|---|---|---|---|---|---|
| TypeScript build (`tsc --noEmit`) | TypeScript `5.9.3`, Node `22` / `24` | Windows, Linux, macOS | `ci` | 2026-12-07 | GitHub Actions run `47766446143` (6/6 pass) |
| Parser, native tool mapping, quota parser & status chip, doctor sanitization | Node `22` / `24` | Windows, Linux, macOS | `unit` (CI + local) | 2026-12-07 | `tests/tool-protocol.test.ts`, `tests/native-tools.test.ts`, `tests/quota.test.ts` |
| Cross-process lock takeover & atomic writes | Node `22` / `24` | Windows, Linux, macOS | `unit` (concurrency) | 2026-12-07 | `tests/conversation-lock.test.ts` |
| ACP streaming (thinking, toolUse, abort, crash recovery, 429 quota, concurrent tabs) | Node `22` / `24`, fake ACP server | Windows, Linux, macOS | `integration` (simulated) | 2026-12-07 | `tests/acp-integration.test.ts` |
| `agy acp` handshake (`initialize`, `session/new`, 20 models, 4 auth methods) | `agy 1.5.25` | Windows 11 (x64) | `contract-probe` (live, 0 tokens) | 2026-12-06 | `compat/baselines/agy-1.5.25.json` (`node compat/probe-cli.ts`) |
| `agy --print /usage --output-format json` (Gemini + Claude quota groups) | `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` (0 tokens) | 2026-12-06 | Live CLI verification |
| Gentle Shell CLI & Desktop (GPUI / `--mode rpc`) with Engram and native Pi tools | `gentle-pi 5.1.0`, `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` | 2026-12-07 | Active host session (`~/.gentle-shell/agent/settings.json`) |
| npm tarball contents (`@roddcode/pi-antigravity-native`) | npm CLI | Windows, Linux | `packaging` (CI + local) | 2026-12-07 | `npm pack --dry-run` (59 files, 157.5 kB) |

## Pending verification

| Surface / Component | Status | Notes |
|---|---|---|
| Live authenticated session in standalone Pi Coding Agent (`1.7.x` / `1.8.x`) | Pending | Uses the same Pi extension API verified in Gentle Shell; standalone live pass not yet logged |
