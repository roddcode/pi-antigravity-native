# Changelog

All notable user-facing changes to `@roddcode/pi-antigravity-native` are documented in this file.

## [Unreleased]

### Added
- Independent package identity `@roddcode/pi-antigravity-native` built on the MIT `@timmyjl12/pi-agy-bridge@0.5.3` ACP `nothing parked` architecture.
- Live subscription quota query via `/agy-native quota` (`agy --print /usage --output-format json`, 0 tokens consumed) with TTL caching, in-flight deduplication, and `onResponse` telemetry headers (`x-antigravity-quota-5h`, `x-antigravity-quota-weekly`, `x-ratelimit-remaining`).
- Sanitized `/agy-native doctor` diagnostics with host detection (`Pi`, `Gentle Shell`, `Gentle Shell Desktop RPC`), home-path redaction, and cached quota summary.
- `agy 1.5.25` compatibility baseline (`compat/baselines/agy-1.5.25.json`) verified with zero breaking drift.
- Cross-platform unit, concurrency, and fake-ACP integration test suite (`node --test tests/*.test.ts`) plus GitHub Actions CI for Windows, Linux, and macOS.
