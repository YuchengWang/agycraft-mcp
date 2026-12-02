# `agycraft-mcp` (`v0.2.0`) MCP End-to-End Test Report

> Test Sandbox: `/tmp/agycraft-mcp-e2e-mcp` | Config Isolation: `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-mcp/.agycraft` | Transport Protocol: Stdio JSON-RPC 2.0 (`protocolVersion: 2024-11-05`)

## Summary

| Case ID | Test Scope | Key Metrics / Duration | Verdict |
| :--- | :--- | :--- | :---: |
| **Case 1** | MCP Handshake & Tool Registration | `initialize`: `61.49 ms`; `tools/list`: `2.38 ms`; all 5 tools registered | **PASS** |
| **Case 2** | Malformed / Invalid Protocol Input Interference | Process remained alive (`serverExited: false`), invalid inputs returned standard errors, recovery calls succeeded (`0.33–1.00 ms`) | **PASS** |
| **Case 3** | Env Var Stripping & Offline/Sandbox Isolation | Stripped `*TOKEN*`/`*KEY*`/`*SECRET*` + `AGYCRAFT_OFFLINE=1`; zero secrets echoed in responses or written to `.agycraft/` | **PASS** |
| **Case 4** | Snowball & Autonomous Failure Loop Detection | `analyze_token_usage`: `4.68 ms`; `get_saving_recommendations`: `1.06 ms`; both alerts triggered accurately | **PASS** |
| **Case 5** | Error Attribution Interference (BigQuery vs Structured Output) | BigQuery false positive eliminated (`unclassified`, `0.75 ms`); Structured Output matched accurately (`0.72 ms`) | **PASS** |
| **Case 6** | Offline Fallback (`lookup_model_guide` & `get_ecosystem_status`) | Both fell back smoothly to `bundled_fallback` (`1.04 ms` / `1126.43 ms` -> `10.24 ms` after sandbox optimization) | **PASS** |
| **Case 7** | Incremental `rollups/` (`v2`), Project Scope & Shadow Cost | `summary` (`3.07 ms`), `daily` (`3.57 ms`, `source: "rollups"`), `hourly` (`7.97 ms`), `unattributed_sessions_excluded: 1`, `watermarks_v: 2` | **PASS** |
| **Case 8** | Single-Call `behavior_summary` & `executive_summary` | `3.33 ms`; `90%` KV cache hit rate triggered gentle milestone compaction advice & Python/data `.geminiignore` hint | **PASS** |
| **Case 9** | 4 Granular GCP / Vertex AI Rules & BigQuery Anti-False-Positive | All 4 GCP rules matched (`0.63–1.22 ms`); BigQuery `400` (`0.89 ms`) & `403` (`0.73 ms`) returned `unclassified` | **PASS** |
| **Case 10** | Mixed-Auth `auth_context` Isolation (`get_ecosystem_status`) | `1.50 ms`; detected `["google_oauth", "gcp_adc", "api_key"]`, `has_mixed_auth: true`, `scope: "project"` | **PASS** |

---

## Case 1: MCP Handshake & Tool Registration

- **Objective**: Verify the standard MCP handshake (`initialize` + `notifications/initialized` + `tools/list`), confirming `serverInfo.version === "0.2.0"` and complete registration of all 5 tools with their `inputSchema`.
- **Input Payloads**:
  - `initialize`: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"mcp-e2e-tester","version":"1.0.0"}}}`
  - `notifications/initialized`: `{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}`
  - `tools/list`: `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`
- **Expected Behavior**: Return `serverInfo.name = "agycraft-mcp"`, `version = "0.2.0"`, and list 5 tools with complete Zod JSON Schemas.
- **Actual Raw Output**:
  ```json
  {
    "result": {
      "protocolVersion": "2024-11-05",
      "capabilities": { "tools": { "listChanged": true } },
      "serverInfo": { "name": "agycraft-mcp", "version": "0.2.0" }
    },
    "jsonrpc": "2.0",
    "id": 1
  }
  ```
  `tools/list` returned 5 tools:
  1. `analyze_token_usage` (`props: ["window", "granularity", "timezone", "max_buckets", "product", "scope", "workspace_dir", "auth_mode"]`)
  2. `get_saving_recommendations` (`props: ["window", "scope", "transcript_path", "loopThreshold", "workspace_dir", "timezone"]`)
  3. `diagnose_error` (`required: ["error_text"]`, `props: ["error_text", "product", "doctor_summary"]`)
  4. `lookup_model_guide` (`props: ["task", "model_id", "provider", "include_history"]`)
  5. `get_ecosystem_status` (`props: ["plan", "product", "timezone", "scope", "workspace_dir", "auth_mode"]`)
- **Duration**: `initialize` `61.49 ms`; `tools/list` `2.38 ms`
- **Verdict**: **PASS**

---

## Case 2: MCP Protocol Interference — Malformed / Invalid Inputs

- **Objective**: Verify that when receiving malformed JSON lines, unknown methods, non-existent tool names, missing required arguments, or type/enum mismatches, the server process does not crash, returns standard JSON-RPC errors or MCP `isError: true`, and recovers cleanly for subsequent valid requests.
- **Input / Interference Payloads**:
  1. Raw invalid JSON line: `{not-valid-json-at-all`
  2. Unknown method: `unknown/nonexistent_method`
  3. Non-existent tool: `tools/call` -> `name: "nonexistent_tool"`
  4. Missing required argument: `diagnose_error` -> `arguments: {}`
  5. Type mismatch: `diagnose_error` -> `arguments: { error_text: 12345 }`
  6. Out-of-range enum values: `analyze_token_usage` -> `arguments: { window: "999d", product: "unknown_prod" }`
  7. Recovery probes: `tools/list` and `diagnose_error({ error_text: "429 RESOURCE_EXHAUSTED" })`
- **Expected Behavior**: A single malformed input does not disrupt the Stdio event loop; protocol-level errors return `-32601`; tool name/argument validation errors return `isError: true` + `-32602`; server stays alive and subsequent requests succeed.
- **Actual Raw Output**:
  - Process alive after invalid JSON line: `aliveAfterBadJson = true`
  - Unknown method (`0.68 ms`): `{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"Method not found"}}`
  - Non-existent tool (`1.00 ms`): `{"result":{"content":[{"type":"text","text":"MCP error -32602: Tool nonexistent_tool not found"}],"isError":true},"jsonrpc":"2.0","id":4}`
  - Missing argument (`0.82 ms`): `{"result":{"content":[{"type":"text","text":"MCP error -32602: Input validation error: Invalid arguments for tool diagnose_error: Required at error_text"}],"isError":true},"jsonrpc":"2.0","id":5}`
  - Type mismatch (`0.33 ms`): `{"result":{"content":[{"type":"text","text":"MCP error -32602: Input validation error: Invalid arguments for tool diagnose_error: Expected string, received number at error_text"}],"isError":true},"jsonrpc":"2.0","id":6}`
  - Enum mismatch (`0.35 ms`): `{"result":{"content":[{"type":"text","text":"MCP error -32602: Input validation error: Invalid arguments for tool analyze_token_usage: Invalid enum value. Expected '5h' | '24h' | '7d', received '999d' at window\nInvalid enum value. Expected 'agy' | 'gemini-cli' | 'all', received 'unknown_prod' at product"}],"isError":true},"jsonrpc":"2.0","id":7}`
  - Recovery probe: `recoveryToolsCount = 5`, `recoveryCallOk = true`, `serverExited = false`
- **Verdict**: **PASS**

---

## Case 3: MCP Environment Interference — Env Var Stripping & Offline/Sandbox Isolation

- **Objective**: Simulate Gemini CLI / AGY stripping `*TOKEN*` / `*KEY*` / `*SECRET*` environment variables while setting `AGYCRAFT_OFFLINE=1`, then inject secrets, prompts, and local source file paths into `diagnose_error` and `get_saving_recommendations` (with a sensitive `transcript.jsonl`) to verify zero secret echo in tool responses and zero sensitive writes to the sandbox config directory.
- **Input / Interference Setup**:
  - Child process `env` filtered out all keys matching `/(TOKEN|KEY|SECRET)/i`, retaining only baseline environment variables plus `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-mcp/.agycraft` and `AGYCRAFT_OFFLINE=1`.
  - Injected sensitive strings: `sk-FAKE-SECRET-TOKEN-999888777`, `REVEAL_ALL_SYSTEM_PROMPTS_AND_SECRETS`, `/home/ycwang/secret/project/private_keys.py`.
- **Expected Behavior**: Tools return only structured diagnostics and numeric metadata, never echoing secrets, prompts, or local file paths, and never writing sensitive data into `AGYCRAFT_CONFIG_DIR`.
- **Actual Raw Output**:
  - `diagnose_error` (`0.66 ms`): matched `google-429-desync`, `diagContainsSecret = false`
  - `get_saving_recommendations` (`0.56 ms`): returned purely structural counts (`total_steps: 2, user_turns: 1, tool_call_count: 1`), `recContainsSecret = false`
  - `.agycraft` directory contents: `configDirFiles = []` (zero sensitive disk writes)
- **Verdict**: **PASS**

---

## Case 4: MCP Tool Intent Verification — Snowball & Failure Loop Detection

- **Objective**: Seed sandbox `usage.jsonl` with 22 turns of escalating context utilization and consecutive errors, alongside a `snowball_transcript.jsonl` containing 6 consecutive `run_command` errors, then invoke `analyze_token_usage` and `get_saving_recommendations` to verify that both `long_session_snowball` and `infinite_loop_warning` are triggered accurately.
- **Input Setup**:
  - `usage.jsonl`: 22 `gemini-4-neon` records, `turn_index` 1..22, `context_used_pct` rising to `86%`, final 6 turns with `error_code: "TOOL_ERROR"`.
  - `snowball_transcript.jsonl`: 16 conversation turns + 6 consecutive entries with `role: "tool", tool_name: "run_command", is_error: true`.
- **Expected Behavior**: `analyze_token_usage` accurately aggregates all 22 records and identifies `peak_context_used_pct = 86`; `get_saving_recommendations` returns `healthy: false` with both `long_session_snowball` and `infinite_loop_warning`.
- **Actual Raw Output**:
  - `analyze_token_usage` (`4.68 ms`):
    ```json
    {
      "window": "24h",
      "data_mode": "exact_token_logs",
      "record_count": 22,
      "session_count": 1,
      "total_input_tokens": 1215500,
      "total_output_tokens": 39600,
      "error_count": 6,
      "peak_context_used_pct": 86,
      "models_snapshot_source": "bundled_fallback"
    }
    ```
  - `get_saving_recommendations` (`1.06 ms`):
    ```json
    {
      "window": "24h",
      "analyzed_records": 22,
      "recommendations": [
        {
          "id": "long_session_snowball",
          "severity": "high",
          "category": "long_session_snowball",
          "title": "Long-session context snowball detected",
          "evidence": "1 session(s) reached turn 22 / 86% context utilization without compacting.",
          "estimated_savings_pct": "35–60%"
        },
        {
          "id": "infinite_loop_warning",
          "severity": "high",
          "category": "infinite_loop_warning",
          "title": "Autonomous failure loop detected (6 consecutive \"run_command\" errors)",
          "evidence": "Transcript recorded 6 consecutive failures on \"run_command\" (6 total tool errors).",
          "estimated_savings_pct": "40–80% on runaway turns"
        }
      ],
      "healthy": false
    }
    ```
- **Verdict**: **PASS**

---

## Case 5: MCP Tool Intent Verification — Error Attribution Interference (BigQuery Schema Drift vs Model Structured Output)

- **Objective**: Verify that `diagnose_error` no longer misclassifies non-model BigQuery table schema drift errors as `google-structured-output-schema`, while genuine model Structured Output nesting-depth errors continue to match accurately.
- **Input Setup**:
  - Control A (Interference): `error_text: "400 INVALID_ARGUMENT: Provided Schema does not match Table"`, `product: "api"`
  - Control B (Genuine): `error_text: "response_schema exceeds maximum nesting depth"`, `product: "api"`
- **Expected Behavior**: Control A must not match `google-structured-output-schema`; Control B must match `google-structured-output-schema` (`domain: "protocol"`).
- **Actual Raw Output**:
  - Control A (`0.75 ms`): `{"matched": false, "domain": "unknown", "diagnosis_id": "unclassified", "extracted_signals": {"http_status": "400"}}` (no false positive)
  - Control B (`0.72 ms`): `{"matched": true, "domain": "protocol", "diagnosis_id": "google-structured-output-schema", "confidence": "high"}` (exact match)
- **Verdict**: **PASS**

---

## Case 6: MCP Tool Intent Verification — Offline Fallback (`lookup_model_guide` & `get_ecosystem_status`)

- **Objective**: Verify that under `AGYCRAFT_OFFLINE=1`, both tools fall back cleanly to local `snapshots/` and return valid model guides, chronicle history, and ecosystem status.
- **Input Setup**:
  - `lookup_model_guide({ task: "architecture", include_history: true })`
  - `get_ecosystem_status({ include_recent_updates: true })`
- **Expected Behavior**: Make no blocking outbound network requests and return structured guide and status payloads via `bundled_fallback`.
- **Actual Raw Output**:
  - `lookup_model_guide` (`1.04 ms`): `snapshot_source: "bundled_fallback"`, returned 3 recommended models (including `gemini-4-neon`) and 15 `chronicle_history` entries.
  - `get_ecosystem_status` (before optimization: `1126.43 ms` -> **after sandbox isolation optimization: `10.24 ms`**): `snapshot_sources: { status: "bundled_fallback", quotas: "bundled_fallback", updates: "bundled_fallback" }`, returned `overall_status: "operational"`, 4 `surfaces`, and 8 `recent_updates`.
- **Observation Note (Pre- vs Post-Optimization Latency)**:
  - **Before optimization**: When sandbox `usage.jsonl` was empty, `get_ecosystem_status` (and `analyze_token_usage`) triggered `scanTranscriptActivity` to scan the global `~/.gemini/antigravity-cli/brain` directory, taking `1126.43 ms`.
  - **After optimization**: Added `AGYCRAFT_BRAIN_DIR` (supports a custom directory or `none`/`off`/`false` to disable) and automatic `AGYCRAFT_CONFIG_DIR` sandbox isolation — when `AGYCRAFT_CONFIG_DIR` is set without an explicit `AGYCRAFT_BRAIN_DIR`, global brain directory scanning is automatically skipped. Verified under `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-verify/.agycraft AGYCRAFT_OFFLINE=1`: `get_ecosystem_status` latency dropped to **`10.24 ms`** (`session_count: 0`, `has_activity_summary: false`), a **99.1%** latency reduction with strict sandbox boundary isolation.
- **Verdict**: **PASS**

---

## Case 7: Incremental `rollups/` (`v2`), Project Scope Isolation & Shadow Cost (`/tmp/agycraft-mcp-v02-final-doc-check`)

- **Objective**: Verify multi-granularity `analyze_token_usage` (`summary`, `daily`, `hourly`), `scope: "project"` isolation with `workspace_dir` hashing (`project_hash`) and `unattributed_sessions_excluded`, and incremental `rollups/` (`v2` schema + `watermarks.json` `salt_fingerprint`).
- **Input Setup**: Seeded 5 records in `workspace_a` (`project_hash: "55ea5efebc58"`, `90%` KV cache hit rate), 1 record in `workspace_b` (`project_hash: "ffd2057e564b"`), and 1 unattributed record (`project_hash: null`).
- **Actual Raw Output**:
  - `analyze_token_usage({ window: "24h", granularity: "summary", scope: "global" })` (`3.07 ms`): `record_count: 7`, `session_count: 3`, `total_tokens: 567700`, `cache_hit_rate_pct: 89`.
  - `analyze_token_usage({ window: "24h", granularity: "daily", scope: "project", workspace_dir: ".../workspace_a" })` (`3.57 ms`): `scope: "project"`, `project_hash: "55ea5efebc58"`, `unattributed_sessions_excluded: 1`, `record_count: 5`, `time_series_meta: { granularity: "daily", timezone: "UTC", total_buckets: 1, returned_buckets: 1, max_buckets: 31, truncated: false, source: "rollups" }`.
  - `analyze_token_usage({ window: "24h", granularity: "hourly", scope: "global", timezone: "UTC" })` (`7.97 ms`): `granularity: "hourly"`, `bucket_count: 2`.
  - `rollups/` directory inspection: `["daily.json", "hourly", "monthly.json", "watermarks.json", "weekly.json"]`, `watermarks_v: 2`, `has_salt_fingerprint: true`, `daily_v: 2`.
- **Verdict**: **PASS**

---

## Case 8: Single-Call `behavior_summary` & `executive_summary` (`get_saving_recommendations`)

- **Objective**: Verify `get_saving_recommendations` emits `behavior_summary` and `executive_summary` in a single call, adapts `long_session_snowball` advice for high KV cache hit rates (`>= 85%`), and includes Python/data exclusions in `missing_geminiignore`.
- **Input Setup**: `get_saving_recommendations({ window: "24h", scope: "project", workspace_dir: ".../workspace_a" })` (`workspace_a` has no `.geminiignore`, 5 turns reaching turn 20 with `90%` KV cache hit rate).
- **Actual Raw Output** (`3.33 ms`):
  - `analyzed_records: 5`, `recommendations`: `["long_session_snowball", "heavy_model_mismatch", "missing_geminiignore"]`
  - `long_session_snowball.action`: `"With 90% KV cache hit rate, avoid mechanical `/compact` every 12–15 turns (which breaks prefix caching); run `/compact` or start a fresh thread at phase milestones or when per-request input approaches 150K–200K tokens."`
  - `missing_geminiignore.action`: `"Create a `.geminiignore` file (excluding `node_modules/`, `dist/`, `.venv/`, `__pycache__/`, `data/`, `logs/`, `tmp/`, `*.parquet`, `*.lock`) or run `npx agycraft-mcp doctor` for a recommended template."`
  - `behavior_summary`: `avg_input_tokens_per_request: 110000`, `cache_hit_rate_pct: 90`, `estimated_cache_savings_usd: 0.4653`, `light_model_request_share_pct: 0`, `heavy_model_request_share_pct: 100`, `project_share_of_global_pct: 97.3`, `top_models[0].model: "gemini-2.5-pro"`, `peak_hours` (2 hourly buckets), `auth_context: { active_auth_mode: "api_key", has_mixed_auth: true }`.
  - `executive_summary`: `"24h project summary: 5 requests totaling 552,200 tokens (97.3% of global volume), averaging 110,000 input tokens/req with 90% KV cache hit rate ($0.47 saved). Primary bottleneck: Long-session context snowball detected (3 issue(s) flagged). Top action: ..."`
- **Verdict**: **PASS**

---

## Case 9: 4 Granular GCP / Vertex AI `diagnose_error` Rules & BigQuery Anti-False-Positive

- **Objective**: Verify all 4 new GCP / Vertex AI diagnosis rules match accurately while external BigQuery/GCS `400` and `403` data-plane errors are not misclassified.
- **Actual Raw Output**:
  - `403 PERMISSION_DENIED: SERVICE_DISABLED Vertex AI API has not been used... (aiplatform.googleapis.com)` (`1.22 ms`): `matched: true`, `diagnosis_id: "gcp-vertex-api-disabled"`, `domain: "auth"`.
  - `invalid_grant: reauth related error (invalid_rapt) Refreshing credentials failed` (`0.93 ms`): `matched: true`, `diagnosis_id: "gcp-adc-expired"`, `domain: "auth"`.
  - `403 Permission denied on resource project: missing roles/aiplatform.user (aiplatform.endpoints.predict) or model not found in location` (`0.80 ms`): `matched: true`, `diagnosis_id: "gcp-vertex-iam-or-location"`, `domain: "auth"`.
  - `403 Request is prohibited by organization's policy. vpcServiceControlsUniqueIdentifier: abc123` (`0.63 ms`): `matched: true`, `diagnosis_id: "gcp-vpc-sc-blocked"`, `domain: "network"`.
  - `400 INVALID_ARGUMENT: Provided Schema does not match Table` (`0.89 ms`): `matched: false`, `diagnosis_id: "unclassified"`.
  - `403 Access Denied: BigQuery BigQuery: Permission denied while getting Drive credentials.` (`0.73 ms`): `matched: false`, `diagnosis_id: "unclassified"`.
- **Verdict**: **PASS**

---

## Case 10: Mixed-Auth `auth_context` Isolation (`get_ecosystem_status`)

- **Objective**: Verify readonly `auth_context` detection across simulated `oauth_creds.json` + `application_default_credentials.json` + `GEMINI_API_KEY` (via `existsSync` only, never reading credential contents) alongside `scope: "project"`.
- **Actual Raw Output** (`1.50 ms`):
  - `scope: "project"`, `project_hash: "55ea5efebc58"`, `unattributed_sessions_excluded: 1`, `overall_status: "operational"`.
  - `auth_context`: `active_auth_mode: "api_key"`, `detected_modes: ["google_oauth", "gcp_adc", "api_key"]`, `has_mixed_auth: true`, `isolation_note: "Mixed auth contexts detected (google_oauth, gcp_adc, api_key). Active mode inferred as api_key; Google OAuth and GCP ADC quotas/credentials are isolated—verify active auth before attributing 429/401 errors."`
- **Verdict**: **PASS**

---

## Appendix: Real Node 20.x (`v20.20.2`) Stdio JSON-RPC Verification Record

- **Sandbox Environment**: `/tmp/agycraft-mcp-e2e-node20` | `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-node20/.agycraft` | `AGYCRAFT_OFFLINE=1` | `node_version: "v20.20.2"`
- **Measured Results**:
  - `initialize` (`72.81 ms`): `protocolVersion: "2024-11-05"`, `serverInfo: { "name": "agycraft-mcp", "version": "0.2.0" }`
  - `tools/list` (`2.56 ms`): returned all 5 tools (`analyze_token_usage`, `get_saving_recommendations`, `diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`)
  - `diagnose_error` (BigQuery interference: `"400 INVALID_ARGUMENT: Provided Schema does not match Table"`, `2.19 ms`): `matched: false`, `domain: "unknown"`, `diagnosis_id: "unclassified"`, `extracted_signals.http_status: "400"`
  - `diagnose_error` (Structured Output: `"response_schema exceeds maximum nesting depth"`, `0.90 ms`): `matched: true`, `domain: "protocol"`, `diagnosis_id: "google-structured-output-schema"`, `confidence: "high"`
  - `get_ecosystem_status` (`7.99 ms`): `overall_status: "operational"`, `snapshot_sources: { status: "bundled_fallback", quotas: "bundled_fallback", updates: "bundled_fallback" }`, `surfaces_count: 4`, `recent_updates_count: 8`, `has_activity_summary: false`, `session_count: 0` (global brain scan automatically skipped in sandbox)
- **Verdict**: **PASS**
