# Verification Evaluation (`v0.4.7`)

## Summary Verdict: **PASS**

| Gate | Result | Observed Evidence |
| :--- | :---: | :--- |
| TypeScript (`pnpm typecheck`) | **PASS** | `tsc --noEmit` exited `0` (`0` errors) |
| Unit & Integration (`pnpm test`) | **PASS** | `20` test files passed, `186/186` tests passed (`5.68s`) |
| Bundle Build (`pnpm build`) | **PASS** | `dist/index.js` `577.43 KB` (`26 ms`), `dist/index.d.ts` (`456 ms`) |
| `hook-guard` Real Transcript E2E | **PASS** | Verified against real `358K` transcript (`a5756c46`): `IMAGE_IN_MAIN_SESSION_GUARD` (`force_ask`) and `UNBOUNDED_READ_GUARD` (`force_ask`) triggered as expected |
| `hook-check` Real Transcript E2E | **PASS** | Verified against current `153K` session (`[ctx: 153K \| cache: 97.7% WARM \| idle: 5s \| turns: 183]`, `SUGGEST_COMPACT`) and `358K` session (`URGENT_ROTATE`, `handoff_found: false`) |
| `mcp-audit` Real-Host E2E | **PASS** | `10/11` active servers (`258` tools, `99.1%` lazy savings), detected `3` idle/zombie MCPs (`[近7天0调用]`) |
| `audit_environment` Stdio MCP E2E | **PASS** | `84 ms` connect+list (`6` tools), `81 ms` `audit_environment` returning `mcp_summary`, `rules_hygiene`, and `mcp_zombie_server` |
| `doctor --cost` & `trace-summary` | **PASS** | Rendered 24h cost (`4,952` reqs), `GITHUB_STAR_HINT`, and `/compact 减负 ROI` row |
