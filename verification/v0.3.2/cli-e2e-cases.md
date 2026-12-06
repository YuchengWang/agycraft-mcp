# CLI End-to-End Cases (`v0.3.2`)

All CLI E2E checks ran against compiled `dist/index.js` under `AGYCRAFT_READONLY=1` and isolated `/tmp/agycraft-e2e-v032` state.

## 1. CLI Help & `hook-guard` Registration
- **Command**: `node dist/index.js --help`
- **Result**: Exit `0` (`76 ms`), lists `agycraft-mcp hook-guard [--transcript <path>] [--state-file <path>] [--lang en|zh|auto]`.

## 2. Direction 2 — `doctor --json --lang zh` (Real MarketSightAI Host Workspace)
- **Command**: `AGYCRAFT_READONLY=1 AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-v032 node dist/index.js doctor --json --lang zh`
- **Result**: Exit `0`, wall-clock **`732.26 ms`**, stdout `13,716` bytes, stderr `0` bytes.
- **Observed `rules_and_skills_audit.totals`**:
  - `total_files`: `52` (`rule_files`: `11`, `skill_files`: `41`, `deduplicated_symlinks`: `0`)
  - `resident_bytes`: `64,745` (`rules_bytes`: `41,654`, `skill_frontmatter_bytes`: `23,091`, `skill_body_bytes`: `467,452`)
  - `resident_tokens`: `18,722` (`rules_tokens`: `12,873`, `skill_frontmatter_tokens`: `5,849`, `skill_body_tokens`: `118,804`)
- **Triggered Checks**:
  1. `rules_bloat` (`error`)
  2. `skill_frontmatter_bloat` (`warn`)
  3. `rule_shadow_duplicate` (`warn`) — `plugin:marketsightai-cli/rules/AGENTS.md <-> project:.agent/plugins/marketsightai-cli/rules/AGENTS.md (plugin_shadow, 60%)`
  4. `skill_body_oversize` (`error`) — 5 skills `>= 20 KB` (Top 3: `skill:google-cloud/google_maps_platform` 35.4 KB, `skill:google-cloud/workspace_integration` 32.4 KB, `skill:google-cloud/firebase_write_rules` 29.9 KB)
- **Privacy Audit (13,716-byte stdout)**: `0` `/home/` or `/Users/` paths, `0` usernames, `0` Windows paths, `0` credential patterns, `0` raw rule body leaks.

## 3. Direction 1 — `PreToolUse hook-guard` E2E
All cases executed with `--state-file /tmp/agycraft-e2e-v032/inflight_watchdog.json`:

| Case | Input Scenario | Exit Code | Latency | Decision & Reason |
| :--- | :--- | :---: | :---: | :--- |
| **A (Fail-Open)** | Malformed stdin `{bad json` | `0` | `73.43 ms` | `{"decision":"allow"}` |
| **B1 (Polling #1)** | `manage_task` (`Action: "list"`) | `0` | `70.57 ms` | `{"decision":"allow"}` |
| **B2 (Polling #2)** | `manage_task` (`Action: "list"`) | `0` | `70.18 ms` | `{"decision":"allow"}` |
| **B3 (Polling #3)** | 3rd consecutive `manage_task` | `0` | `70.45 ms` | `{"decision":"force_ask","reason":"POLLING_LOOP_GUARD: Detected 3 consecutive polling/identical calls (manage_task); HOLD / COMPACT_NOW or yield turn."}` |
| **C1 (Shell Sleep)** | `run_command` (`sleep 30`) | `0` | `72.42 ms` | `{"decision":"force_ask","reason":"SHELL_SLEEP_GUARD: Detected shell sleep timer; use the schedule tool instead of blocking sleep."}` |
| **C2 (Async Missing Timeout)** | `run_command` (`WaitMsBeforeAsync: 500`, no `NotificationTimeoutSeconds`) | `0` | `71.81 ms` | `{"decision":"force_ask","reason":"SHELL_ASYNC_GUARD: Background/async command missing NotificationTimeoutSeconds; set NotificationTimeoutSeconds or use schedule."}` |
| **D (Subagent >=200K)** | Synthetic non-interactive transcript (`210,000` input tokens) | `0` | `71.79 ms` | `{"decision":"force_ask","reason":"COMPACT_NOW: Subagent context reached 210K (>=200K circuit breaker); wrap up and report back immediately."}` |
| **E1 (Real 5.25 MB Transcript)** | `transcript.jsonl` (`5,247,743` bytes) | `0` | `73.17 ms` | `{"decision":"allow"}` |
| **E2 (Real 6.87 MB Transcript)** | `transcript_full.jsonl` (`6,870,324` bytes) | `0` | `77.39 ms` | `{"decision":"allow"}` |

- **Watchdog State Privacy Audit (`inflight_watchdog.json`)**: Session keys hashed to 12-hex SHA-256; entries contain only `{"tool": "<name>", "argsHash": "<12-hex>", "ts": <epoch_ms>}` with zero raw command lines, prompts, or file paths.

## 4. Direction 3-adjacent — Static MCP Audit (`mcp-audit` & `doctor.mcp_audit`)
- **Command (`--json`)**: `AGYCRAFT_READONLY=1 AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-mcp node dist/index.js mcp-audit --cwd /home/ycwang/work/marketsightai/code/MarketSightAI --json --lang zh`
- **Result**: Exit `0`, wall-clock **`93 ms`**, stdout `14,375` bytes, stderr `0` bytes.
- **Command (Human-Readable)**: `... mcp-audit --cwd /home/ycwang/work/marketsightai/code/MarketSightAI --lang zh` -> Exit `0`, wall-clock **`89 ms`**, stdout `5,764` bytes (63 lines).
- **Observed Global vs Project Breakdown**:
  - **Global** (`8/9` enabled): `164` tools, `652` tokens/turn (lazy manifest), `87,103` full schema tokens.
  - **Project** (`2/2` enabled): `12` tools, `60` tokens/turn (lazy manifest), `3,465` full schema tokens.
  - **Combined**: `10/11` active servers, `176` tools, `712` per-turn manifest tokens vs `90,568` full schema tokens (**`89,856` tokens / `99.2%` saved via Lazy loading**).
  - **Top-3 Heaviest MCPs**: `concat` (`42,439` schema tok, `162` manifest tok/turn, `182` instructions tok, `46` tools), `cua` (`22,546` schema tok, `151` manifest tok/turn, `427` instructions tok, `40` tools), `chrome_devtools` (`13,368` schema tok, `192` manifest tok/turn, `48` tools).
  - **Stale Caches (`2`)**: `gemini-api_gemini-api-docs` (`580` tok) and `marketsightai-cli_marketsightai-cli` (`401` tok).
  - **Triggered Checks (`5`)**: `mcp_heavy_schema` (`error`), `mcp_many_tools` (`warn`), `mcp_shadow_duplicate` (`warn`, `marketsightai-cli`), `mcp_functional_overlap` (`info`, `["cua", "chrome_devtools"]`), `mcp_stale_cache` (`info`).
- **`doctor --json --lang zh` Integration**: Exit `0`, wall-clock **`724 ms`**, stdout `14,991` bytes; `mcp_audit` summary populated and `mcp_heavy_schema` / `mcp_shadow_duplicate` surfaced in `checks`.
- **Privacy Audit**: `0` occurrences of `/home/`, `/Users/`, `ycwang`, `command`, `args`, `env`, or credential patterns (`sk-`, `AIza`, `ghp_`, `Bearer`) in `mcp-audit` JSON & text outputs.
