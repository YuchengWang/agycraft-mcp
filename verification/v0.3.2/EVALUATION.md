# Verification Evaluation (`v0.3.2`)

## Summary Verdict: **PASS**

| Gate | Result | Observed Evidence |
| :--- | :---: | :--- |
| TypeScript (`pnpm typecheck`) | **PASS** | `tsc --noEmit` exited `0` (0 errors) |
| Unit & Integration (`pnpm test`) | **PASS** | `16` test files passed, `160/160` tests passed |
| Bundle Build (`pnpm build`) | **PASS** | `dist/index.js` `452.99 KB` (`22 ms`), `dist/index.d.ts` (`443 ms`) |
| `doctor` Rules & Skills E2E | **PASS** | `732.26 ms` on real MarketSightAI repo; detected `52` files / `18,722` resident tokens & all 4 checks |
| `mcp-audit` Global & Project E2E | **PASS** | `93 ms` JSON / `89 ms` text; `10/11` active MCPs (`176` tools, `712` manifest tok vs `90,568` schema tok, `99.2%` lazy savings) |
| `hook-guard` PreToolUse E2E | **PASS** | `70.18–77.39 ms` across Fail-Open, 3x polling loop, shell sleep/async, 200K subagent, and `6.87 MB` transcript |
| Privacy & Sandbox Audit | **PASS** | `0` leaked paths, prompts, `env`/`args`, or secrets across `doctor`, `mcp-audit`, and `inflight_watchdog.json` |
| MCP Stdio Smoke Check | **PASS** | `464.15 ms`, `serverInfo.version === "0.3.2"`, `5` tools, `get_ecosystem_status` healthy |

## Minor Observation
- `node dist/index.js --version` currently exits `1` (`Unknown subcommand: --version`) because `src/index.ts` does not register a `--version` / `-v` flag; `package.json` and MCP `serverInfo.version` both report `"0.3.2"`. Tracked for a future CLI ergonomics patch.
