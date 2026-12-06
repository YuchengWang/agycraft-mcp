# Verification Evaluation (`v0.4.0` Multi-Platform)

## Summary Verdict: **PASS**

| Gate | Result | Observed Evidence |
| :--- | :---: | :--- |
| TypeScript (`pnpm typecheck`) | **PASS** | `tsc --noEmit` exited `0` (0 errors) |
| Unit & Integration (`pnpm test`) | **PASS** | `17` test files passed, `168/168` tests passed (`5.37s`) |
| Bundle Build (`pnpm build`) | **PASS** | `dist/index.js` `494.09 KB` (`23 ms`), `dist/index.d.ts` (`427 ms`) |
| Multi-Platform `mcp-audit` E2E | **PASS** | `90 ms`, `14` servers across `agy`, `cursor`, `claude-code`, `codex` (`216` tools, `99.2%` lazy savings) |
| Multi-Platform `doctor` E2E | **PASS** | `749 ms`, `52` rule/skill files + `mcp_audit` summary, `0` leaks |
| Real-Host `claude-code` Collector | **PASS** | `8 ms` (`window: "all"`), `5` sessions / `40` records / `1,853,288` tokens (`message.id` deduplicated) |
| Real-Host `codex` Collector | **PASS** | `462 ms` (`window: "all"`), `25` sessions / `4,746` records / `677,881,488` tokens (single-source `token_count`, `1` subagent) |
| Cross-Platform `hook-guard` E2E | **PASS** | `77 ms` Claude Code `PreToolUse` `permissionDecision: "ask"`, `237 ms` Fail-Open `allow` |
| Privacy & Sandbox Cleanup | **PASS** | `0` leaked paths, prompts, `env`/`args`, or secrets; `/tmp/agycraft-e2e-multi` cleaned (`CLEANUP_OK`) |
