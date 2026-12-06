# Release Verification Evaluation (`v0.3.0` / `v0.3.1`)

## Summary

- **Unit & Integration Tests**: **142/142 passed** across 13 test files (`pnpm test`, `vitest run`).
- **Type Safety & Build**: `pnpm typecheck` (`tsc --noEmit`) and `pnpm build` (`tsup`) both exited `0`.
- **CLI & MCP Stdio E2E**: Both CLI readonly checks (`doctor --json`, `doctor --cost --window 7d --json`) and all 7 live MCP Stdio JSON-RPC 2.0 checks (`initialize`, `tools/list`, and all 5 registered tools) passed against isolated sandbox fixtures.

## Key Findings & Fixes Applied

1. **Dynamic Server Version Resolution (`0.3.1`)**: Live `initialize` E2E verification caught that `src/server.ts` still returned a hardcoded `"0.2.5"` in `serverInfo.version`. Updated `src/server.ts` to use `getPackageVersion()` from `src/paths.ts` (and updated the static fallback in `src/paths.ts` to `"0.3.1"`).
2. **`v0.3.0` Session-Kind & Subagent Attribution**: Verified `by_session_kind` splits across `parent`, `user_subagent`, `agy_monitor_sonar`, `agy_monitor_flash_lite`, and `agy_checkpoint` with strict USD cost conservation.

## Verdict

- **Go** for `v0.3.1` release.
