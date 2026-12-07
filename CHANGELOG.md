# Changelog

User-facing changes to `@roddcode/pi-antigravity-native`.

## [0.1.0] - 2026-12-07

### Added
- Initial release built on `@timmyjl12/pi-agy-bridge@0.5.3` (`agy acp`, native Pi tool execution without parked turns, native thinking streaming, default-agent quota rate).
- `/agy-native quota` command using `agy --print /usage --output-format json` (0 tokens) with TTL caching, `onResponse` quota headers (`x-antigravity-quota-5h`, `x-antigravity-quota-weekly`, `x-ratelimit-remaining`), native Gentle Shell subscription usage integration via `gentle-pi:usage-source/v1` (active-bucket scoping + post-turn refresh in CLI and GPUI Desktop), plain-text status bar fallback (`agy-quota`) for standalone Pi, and once-per-threshold low-quota warnings.
- `/agy-native doctor` host detection (`Pi`, `Gentle Shell`, `Gentle Shell Desktop RPC`), home-path redaction, and cached quota summary.
- `agy 1.5.25` compatibility baseline (`compat/baselines/agy-1.5.25.json`).
- Unit, concurrency, and simulated ACP integration tests (`node --test tests/*.test.ts`) plus CI for Windows, Linux, and macOS.
