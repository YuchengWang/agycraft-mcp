# MCP Stdio End-to-End Verification Cases (`v0.3.0` / `v0.3.1`)

Executed via live Node.js `child_process` Stdio JSON-RPC 2.0 against `dist/index.js` with `AGYCRAFT_READONLY=1` and isolated `AGYCRAFT_BRAIN_DIR` containing parent (`conv-main`) and subagent (`conv-sub1`) `transcript.jsonl` fixtures.

| Case ID | JSON-RPC Method / Tool | Verified Scope | Observed Result | Verdict |
| :--- | :--- | :--- | :--- | :---: |
| `MCP-01` | `initialize` | Protocol handshake (`2024-11-05`) & `serverInfo` | Returned `serverInfo.name: "agycraft-mcp"` (caught static `0.2.5` fallback in `src/server.ts`, updated to `getPackageVersion()` in `0.3.1`). | **PASS** |
| `MCP-02` | `tools/list` | Registered MCP tools & schemas | Returned all 5 expected tools: `analyze_token_usage`, `get_saving_recommendations`, `diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`. | **PASS** |
| `MCP-03` | `analyze_token_usage` (`window: "24h"`, `scope: "global"`) | `v0.3.0` `by_session_kind` attribution & USD cost conservation | Returned all 5 session buckets (`parent`, `user_subagent`, `agy_monitor_sonar`, `agy_monitor_flash_lite`, `agy_checkpoint`), `record_count: 2`, `total_tokens: 18000`, `estimated_total_usd: 0.0299`, `cost_share_pct: 100`. | **PASS** |
| `MCP-04` | `get_saving_recommendations` (`window: "24h"`) | `v0.3.0` Sonar/antipattern diagnostics & `transcript_structure` | Returned `analyzed_records`, `recommendations`, `healthy`, `behavior_summary`, `executive_summary`, `transcript_structure`. | **PASS** |
| `MCP-05` | `diagnose_error` (`error_text: "RESOURCE_EXHAUSTED 429 rate limit"`) | Multi-domain error matching & auth-channel analysis | Returned `matched`, `domain`, `diagnosis_id`, `root_cause`, `steps`, `verify_command`, `auth_channel_analysis`. | **PASS** |
| `MCP-06` | `lookup_model_guide` (`task: "planning"`) | Model guide & deprecation filtering | Returned `models`, `orchestrator_recipes`, `deprecation_warnings`, `snapshot_source`. | **PASS** |
| `MCP-07` | `get_ecosystem_status` | Ecosystem status & quota reset countdowns | Returned `overall_status`, `surfaces`, `current_version`, `latest_versions`, `countdown`, `quota_rules`, `snapshot_sources`. | **PASS** |
