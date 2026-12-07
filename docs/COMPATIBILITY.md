# Compatibility Matrix

Empirical verification record for `@roddcode/pi-antigravity-native`. Simulated tests and live authenticated runs are explicitly separated.

## Verified environments

| Surface / Component | Version / Runtime | OS | Validation Level | Date | Reference |
|---|---|---|---|---|---|
| TypeScript build (`tsc --noEmit`) | TypeScript `5.9.3`, Node `v24.22.3` | Windows 11 (x64) | `unit` | 2026-12-06 | `npx tsc --noEmit` |
| Parser, native tool mapping, quota parser, doctor sanitization | Node `v24.22.3` | Windows 11 (x64) | `unit` | 2026-12-06 | `tests/tool-protocol.test.ts`, `tests/native-tools.test.ts`, `tests/quota.test.ts` |
| Cross-process lock takeover & atomic writes | Node `v24.22.3` | Windows 11 (x64) | `unit` (concurrency) | 2026-12-06 | `tests/conversation-lock.test.ts` |
| ACP streaming (thinking, toolUse, abort, crash recovery, 429 quota, concurrent tabs) | Node `v24.22.3`, fake ACP server | Windows 11 (x64) | `integration` (simulated) | 2026-12-06 | `tests/acp-integration.test.ts` |
| `agy acp` handshake (`initialize`, `session/new`, 20 models, 4 auth methods) | `agy 1.5.25` | Windows 11 (x64) | `contract-probe` (live, 0 tokens) | 2026-12-06 | `compat/baselines/agy-1.5.25.json` (`node compat/probe-cli.ts`) |
| `agy --print /usage --output-format json` (Gemini + Claude quota groups) | `agy 1.5.25` | Windows 11 (x64) | `live-authenticated` (0 tokens) | 2026-12-06 | Live CLI verification |
| npm tarball contents (`@roddcode/pi-antigravity-native`) | npm CLI | Windows 11 (x64) | `packaging` | 2026-12-06 | `npm pack --dry-run` |

## Pending verification

| Surface / Component | Status | Notes |
|---|---|---|
| Live authenticated multi-turn session in Gentle Shell CLI (`gentle-pi 5.1.0`) | Pending | Requires switching active host extension from `@3d24rd0/pi-antigravity-bridge` |
| Live authenticated session in Gentle Shell Desktop (GPUI / `--mode rpc`) | Pending | Verify model picker, thinking streaming, Engram, Gentle Agents, multi-tab isolation |
| Live authenticated session in standalone Pi Coding Agent (`1.7.x` / `1.8.x`) | Pending | - |
| Linux (`ubuntu-latest`) & macOS (`macos-latest`) CI | Pending | Configured in `.github/workflows/ci.yml`; runs on first GitHub push |
