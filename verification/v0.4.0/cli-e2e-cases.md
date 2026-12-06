# Multi-Platform CLI End-to-End Cases (`v0.4.0`)

All CLI checks ran against compiled `dist/index.js` under `AGYCRAFT_READONLY=1` and isolated `/tmp/agycraft-e2e-multi`.

## 1. Multi-Platform `mcp-audit --json --lang zh`
- **Command**: `AGYCRAFT_READONLY=1 AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-multi node dist/index.js mcp-audit --cwd /home/ycwang/work/marketsightai/code/MarketSightAI --json --lang zh`
- **Result**: Exit `0`, wall-clock **`90 ms`**, stdout `17,579` bytes, stderr `0` bytes.
- **Observed Global Breakdown (`12` configured, `11` enabled, `204` tools, `809` tok/turn, `110,076` full schema tok)**:
  - `agy`: `9` configured, `8` enabled, `164` tools (`marketsight` disabled)
  - `cursor`: `1` configured, `1` enabled, `40` tools (`cua`)
  - `claude-code`: `1` configured, `1` enabled, `0` cached tools (`cua-driver`, `remote_or_unprobed_schema`)
  - `codex`: `1` configured, `1` enabled, `0` cached tools (`cua-driver`, `remote_or_unprobed_schema`)
- **Observed Project Breakdown (`2` configured, `2` enabled, `12` tools, `60` tok/turn, `3,465` full schema tok)**:
  - `agy`: `2` configured, `2` enabled (`marketsightai-cli`, `marketsightai-fin-kb`)
- **Combined**: `14` configured, `13` active, `216` tools, `869` per-turn manifest tokens vs `113,541` full schema tokens (**`112,672` tokens / `99.2%` lazy savings**).
- **Privacy Audit**: `0` occurrences of `/home/`, `/Users/`, `ycwang`, `"command"`, `"args"`, `"env"`, `sk-`, `AIza`, `ghp_`.

## 2. Multi-Platform `doctor --json --lang zh`
- **Command**: `cd /home/ycwang/work/marketsightai/code/MarketSightAI && AGYCRAFT_READONLY=1 AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-multi node dist/index.js doctor --json --lang zh`
- **Result**: Exit `0`, wall-clock **`749 ms`**, stdout `15,151` bytes, stderr `0` bytes.
- **`rules_and_skills_audit.totals`**: `rule_files: 11`, `skill_files: 41`, `total_files: 52`, `deduplicated_symlinks: 3`, `resident_bytes: 64,745` (`18,722` tokens), platforms discovered: `shared` + `agy`.
- **`mcp_audit` summary**: `global_enabled: 11`, `project_enabled: 2`, `total_tools: 216`, `per_turn_manifest_tokens: 869`, `full_schema_tokens: 113,541`, `estimated_lazy_savings_tokens: 112,672`, `shadow_duplicates: ["marketsightai-cli"]`, `stale_caches_count: 2`.
- **Privacy Audit**: `0` raw paths, usernames, `"command"`, `"args"`, `"env"`, or credential patterns.

## 3. Cross-Platform `hook-guard --format claude-code`
- **Sleep Guard (`--format auto`)**:
  - Input: `{"session_id":"cc-e2e","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"sleep 30"}}`
  - Result: Exit `0`, **`77 ms`**, stdout: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"SHELL_SLEEP_GUARD: Detected shell sleep timer; use the schedule tool instead of blocking sleep."}}`
  - Watchdog state stored hashed `d803e2a51ba4` and `argsHash: "da8173199ada"`.
- **Fail-Open (`--format claude-code`)**:
  - Input: `{bad json`
  - Result: Exit `0`, **`237 ms`**, stdout: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}`
