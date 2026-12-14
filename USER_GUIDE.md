# agycraft-mcp User Guide (Antigravity `agy`)

> **Scope**: `agycraft-mcp` is built and verified for **Antigravity (`agy`)**. Other environments (Claude Code, Codex CLI, Gemini CLI, Cursor/Windsurf) have not been strictly tested. For installation & sandbox isolation details, see [setup.md](setup.md).

---

## 1. 30-Second Activation (Install + Auto-Guardrails)

Running `agy mcp add` alone only registers passive MCP tools. To enable **automatic runtime protection** (blocking runaway loops, high-watermark image reads, and surfacing live KV cache / handoff reminders), install both the MCP server and the `agy` lifecycle hooks:

```bash
# 1. Run a quick offline health & cost check (zero install)
npx -y agycraft-mcp@latest doctor --cost --window 24h

# 2. Register agycraft as an MCP server in agy
agy mcp add agycraft npx -y agycraft-mcp@latest

# 3. Install agy PreToolUse (hook-guard) & PostInvocation (hook-check) hooks
npx -y agycraft-mcp@latest hook install --apply
```

Once installed, **you don't need to run anything manually during coding** — `agycraft-mcp` works automatically in the background.

---

## 2. How to Ask `agy` to Use `agycraft-mcp` (Prompt Recipes)

You can trigger the 6 registered MCP tools directly in natural language inside `agy`:

| What you want to do | Example prompt in `agy` | MCP Tool invoked |
| :--- | :--- | :--- |
| **Audit token & KV cache usage** | *"Check my `agy` token usage and KV cache hit rate for the last 24h."* | `analyze_token_usage` |
| **Decide whether to `/compact`** | *"Check if this session is bloating or looping, and whether I should `/compact`."* | `get_saving_recommendations` |
| **Diagnose `429` / `403` / MCP errors** | *"Diagnose this error with `agycraft`: `<paste error>`"* | `diagnose_error` |
| **Pick the right model / subagent** | *"Which model should I use for subagent codebase research vs main coding?"* | `lookup_model_guide` |
| **Check quota reset & upstream status** | *"Check live Antigravity upstream status and quota reset countdown."* | `get_ecosystem_status` |
| **Find bloated rules or zombie MCPs** | *"Audit my MCP servers and `AGENTS.md` / `.agent/` rules for token overhead."* | `audit_environment` |

---

## 3. Automatic Runtime Guardrails & Audits

### A. `PreToolUse` Circuit Breaker (`hook-guard`)
Runs before tool execution (Fail-Open, ~10–80 ms):
- **Polling & Repeat Loop Guard**: Halts `>=3` consecutive polling or identical tool calls.
- **Shell Guard**: Catches `sleep` timers and background commands missing `NotificationTimeoutSeconds`.
- **Subagent Budget Gate**: Warns at `>=150K` tokens and blocks at `>=200K` tokens.
- **High-Watermark Read Guard (`>=150K` main session)**:
  - `IMAGE_IN_MAIN_SESSION_GUARD`: Blocks direct `read_file` of `.png/.jpg/.webp/.gif/.bmp/.pdf` in a `>=150K` main session (advises delegating to a subagent returning text-only findings to protect Prompt Cache).
  - `UNBOUNDED_READ_GUARD`: Blocks unbounded `read_file` without `StartLine`/`EndLine` at `>=150K` (advises `quick_outline` or ranged reads).

### B. `PostInvocation` Lifecycle Telemetry & Handoff Check (`hook-check`)
Runs after turns to prevent blind `/compact` decisions:
- **Live Telemetry Tag**: Surfaces exact state `[ctx: 153K | cache: 97.7% WARM | idle: 5s | turns: 183]` (`WARM` / `COOLING` / `COLD`) so you don't break a hot KV cache unnecessarily, and know immediately when idle time (`>=300s`) has cooled the cache.
- **Handoff File Verification**: When `SUGGEST_NEW_SESSION` or `URGENT_ROTATE` triggers, checks whether `tmp/handoff*.md` was updated in the last 10 minutes and reminds you before rotating.

### C. Zombie MCP & `/compact` ROI Audits (CLI)
Run periodically when your workspace feels slow or quota burns fast:

```bash
# Find heavy or idle/zombie MCP servers (0 calls in the last 7 days)
npx -y agycraft-mcp@latest mcp-audit

# Compare daily tokens, KV cache hit rate, upload MB, and /compact ROI
npx -y agycraft-mcp@latest trace-summary --date 2026-12-14 --baseline 2026-12-13
```

---

## 4. CLI Subcommands Reference

| Command | Description |
| :--- | :--- |
| `agycraft-mcp` | Start Stdio MCP Server (default) |
| `agycraft-mcp doctor [--auth-mode <channel>] [--json]` | Run offline preflight, channel isolation, rules/skills hygiene (`rules_and_skills_audit`), & MCP summary checks |
| `agycraft-mcp doctor --cost [--window 5h\|24h\|7d\|30d\|all] [--json]` | Inspect readonly cost breakdown by Canonical Model × Auth Mode (`Shadow Cost` vs `Estimated GCP / API Spend`) |
| `agycraft-mcp mcp-audit [--cwd <path>] [--lang en\|zh\|auto] [--json]` | Global vs Project `agy` MCP audit (token breakdown, dead entrypoints, heavy schemas, shadow duplicates, `[0 calls/7d]` zombie servers) |
| `agycraft-mcp hook install [--apply]` / `uninstall` / `status` | Manage `agy` `PreToolUse` (`hook-guard`) & `PostInvocation` (`hook-check`) hooks in `~/.gemini/config/hooks.json` |
| `agycraft-mcp hook-guard [--format auto\|agy] [--lang en\|zh\|auto]` | `PreToolUse` Fail-Open circuit breaker (polling loops, `sleep`/async guards, tail errors, `>=150K` image/unbounded-read guard, `>=200K` subagent gate) |
| `agycraft-mcp hook-check [--transcript <path>] [--lang en\|zh\|auto]` | `PostInvocation` lifecycle evaluator (KV cache warmth tag, `/compact` timing, `tmp/handoff*.md` check) |
| `agycraft-mcp trace-summary [--date YYYY-MM-DD] [--baseline YYYY-MM-DD] [--json]` | Compare daily tokens, KV cache hit rate, upload MB, and `/compact` ROI (drop % & re-bloat) against a baseline day |
| `agycraft-mcp preflight [--json]` | Live cloud status guard against `status.json`; exits `1` on degraded/incident/429/503/timeout |
| `agycraft-mcp setup` | Print opt-in `agy` hook & sandbox setup snippets |
| `agycraft-mcp wrapped` | Generate a shareable local usage summary card |
| `agycraft-mcp clear-local-data` | Delete `~/.config/agycraft/usage.jsonl`, `.salt`, `cache/`, and `rollups/` |

## 5. Registered MCP Tools Reference

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `analyze_token_usage` | Token rollups, KV cache audit, & `by_session_kind` cost split | `window`, `granularity`, `product`, `scope`, `workspace_dir`, `auth_mode`, `lang` |
| `get_saving_recommendations` | Polling/snowball detection, compaction & `.geminiignore` advice | `window`, `scope`, `loopThreshold`, `transcript_path`, `workspace_dir`, `lang` |
| `diagnose_error` | Channel-isolated error attribution & copyable fix commands | `error_text` (required), `product`, `auth_mode`, `doctor_summary`, `lang` |
| `lookup_model_guide` | Model selection, orchestrator pairings, & deprecation alerts | `task`, `model_id`, `provider`, `include_history`, `lang` |
| `get_ecosystem_status` | Live upstream status, mixed-auth context, & reset countdowns | `plan`, `product`, `scope`, `workspace_dir`, `auth_mode`, `lang` |
| `audit_environment` | Static local MCP & rules/skills hygiene audit (overhead, dead entrypoints, duplicates) | `cwd`, `lang`, `include_details` |
