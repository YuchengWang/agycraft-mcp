# `agycraft-mcp` (`v0.2.1`) MCP Stdio JSON-RPC 2.0 End-to-End Verification Cases

All MCP tests were executed over real `child_process.spawn` Stdio JSON-RPC 2.0 against `/home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js` (`v0.2.1`).

---

## Part A: Real-Project MCP 5-Tool Verification (`MarketSightAI`, `AGYCRAFT_READONLY=1`)

- **Handshake**:
  - `initialize`: `64.97 ms`, `serverInfo: { name: "agycraft-mcp", version: "0.2.1" }`
  - `tools/list`: `1.89 ms`, 5 tools registered (`analyze_token_usage`, `get_saving_recommendations`, `diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`)

### Case M1: `analyze_token_usage` (Canonical Models, `unknown` Zeroing, Scope & Auth Isolation)
| Query Variant | Latency | Total Tokens | `by_model` / Breakdown | `unknown` Count | Leaks |
| :--- | :---: | :---: | :--- | :---: | :---: |
| `global`, `7d`, `summary`, `Asia/Shanghai` (live `modelcraft-web/public/data/v1/` HTTP integration) | `5,120.54 ms` | `2,979,008,506` | `gemini-4-hydrogen` (`22,108` reqs, `2,831,145,081` tok), `gemini-3.8-flash` (`1,037` reqs, `86,493,687` tok), `gemini-3.5-flash-lite` (`16,727` reqs, `26,512,462` tok), `claude-sonnet-5-5` (`172` reqs, `23,866,490` tok), `gemini-4-neon` (`82` reqs, `10,990,786` tok) | **`0` reqs / `0` tok** | `0` |
| `project`, `7d`, `summary`, `Asia/Shanghai` | `4,829.90 ms` | `1,536,615,609` | `gemini-4-hydrogen` (`7,499` reqs), `gemini-3.8-flash` (`907` reqs), `claude-sonnet-5-5` (`17` reqs), `unattributed_sessions_excluded: 754` | **`0` reqs / `0` tok** | `0` |
| `global`, `24h`, `summary`, `Asia/Shanghai` | `3,586.94 ms` | `217,238,696` | `gemini-4-hydrogen` (`1,847`), `gemini-3-8-flash` (`154`), `gemini-3-5-flash-lite` (`636`) | **`0` reqs / `0` tok** | `0` |
| `project`, `24h`, `summary`, `Asia/Shanghai` | `3,768.93 ms` | `151,531,411` | `gemini-4-hydrogen` (`850`), `gemini-3-8-flash` (`154`), `unattributed_sessions_excluded: 50` | **`0` reqs / `0` tok** | `0` |
| `global`, `7d`, `auth_mode: "gcp_adc"` | `3,764.75 ms` | `104,655,599` | `gemini-4-hydrogen` (`674` reqs) — isolated Vertex AI channel | **`0` reqs / `0` tok** | `0` |
| `global`, `7d`, `auth_mode: "google_oauth"` | `3,777.18 ms` | `2,866,081,963` | `gemini-4-hydrogen` (`21,397`), `gemini-3-8-flash` (`1,037`), `gemini-3-5-flash-lite` (`16,727`), `claude-sonnet-5-5` (`172`), `gemini-4-neon` (`82`) | **`0` reqs / `0` tok** | `0` |

- **Key Finding**: `CHECKPOINT` events and `MODEL_TIER_FLASH_LITE` (`16,727` requests) are **100% attributed** in live `analyze_token_usage` (`0` `unknown` requests and `0` `unknown` tokens across all queries).

### Case M2: `get_saving_recommendations` (`scope: "project"`, `window: "7d"`, `timezone: "Asia/Shanghai"`)
- **Latency**: `11,047.11 ms`, `isError: false`, `leaks: []`
- **Observed `channel_reports`**:
  - `google_oauth`: `7,808` analyzed records, `1,437,700,688` tokens (`50%` of global), `avg_input_tokens_per_request: 183,554`, `95.9%` KV cache hit rate, `$1,956.88` shadow cost saved.
  - `gcp_vertex_adc`: `615` analyzed records, `98,914,921` tokens (`94.5%` of global), `avg_input_tokens_per_request: 160,285`, `96.9%` KV cache hit rate, `$136.12` saved.
- **Observed `behavior_summary` & `executive_summary`**:
  - Combined `8,423` requests (`1,536,615,609` tokens, `51.6%` of global), `avg_input_tokens_per_request: 181,855`, `cache_hit_rate_pct: 96%`, `$2,093.00` saved, `auth_context: { active_auth_mode: "gcp_vertex_adc", has_mixed_auth: true }`. Triggered `long_session_snowball` with gentle phase-milestone compaction guidance.

### Case M3: `lookup_model_guide` (Task Filtering, Alias Resolution, Anthropic Provider)
- **Live `modelcraft-web/public/data/v1/models.json` Integration** (`MODELCRAFT_DATA_URL=http://127.0.0.1:<port>`):
  - `provider: "anthropic"` -> returned `['claude-sonnet-5-5', 'claude-sonnet-4-5', 'claude-opus-4-6', 'claude-haiku-4-5']` (`snapshot_source: "remote"` in fresh sandbox, `"cache"` in populated local cache; `9.68 ms`).
- **Bundled `v0.2.1` Snapshot Verification** (isolated `AGYCRAFT_CONFIG_DIR`, `AGYCRAFT_OFFLINE=1`):
  - `task: "planning"` -> returned `['gemini-4-neon', 'claude-opus-4-6', 'gemini-4-carbon']` (`gemini-3.8-flash` filtered out).
  - `model_id: "gemini-3-8-flash"` (legacy alias) -> resolved to `['gemini-3.8-flash']` with `deprecation_warnings: [{ model: "gemini-3.8-flash", lifecycle: "deprecated", deprecated_date: "2026-12-01", replacement_model_id: "gemini-4-hydrogen" }]`.
  - `model_id: "gemini-3.8-flash"` (canonical ID) -> resolved to `['gemini-3.8-flash']` with identical `deprecation_warnings`.
  - `provider: "anthropic"` -> returned `['claude-sonnet-5-5', 'claude-sonnet-4-5', 'claude-opus-4-6', 'claude-haiku-4-5']`.

### Case M4: `diagnose_error` (4-Channel `429 RESOURCE_EXHAUSTED` Isolation + 4 GCP Rules + BigQuery Anti-False-Positive)
| Test Case | Latency | Resolved Channel / Domain | Key Isolation & Root Cause | Leaks |
| :--- | :---: | :--- | :--- | :---: |
| `429 RESOURCE_EXHAUSTED` (`auth_mode: "google_oauth"`) | `1,520.26 ms` | `google_oauth` / `quota` | Accidental `GEMINI_API_KEY` override or 5h/7d shared-bucket exhaustion on `daily-cloudcode-pa.googleapis.com`; `isolation_commands` unsets API/Vertex keys | `0` |
| `429 RESOURCE_EXHAUSTED` (`auth_mode: "gcp_vertex_adc"`) | `1,522.07 ms` | `gcp_vertex_adc` / `quota` | Project/region RPM/TPM or DSQ saturation on `aiplatform.googleapis.com`; `isolation_commands` unsets API keys & exports `GOOGLE_GENAI_USE_VERTEXAI=true` | `0` |
| `429 RESOURCE_EXHAUSTED` (`auth_mode: "gemini_api_key"`) | `1,495.89 ms` | `gemini_api_key` / `quota` | AI Studio Free Tier RPD/RPM ceiling or Tier 1 10-min $10 spend cap on `generativelanguage.googleapis.com` | `0` |
| `429 RESOURCE_EXHAUSTED` (`auth_mode: "vertex_express_key"`) | `1,459.42 ms` | `vertex_express_key` / `quota` | Vertex AI Express Mode 90-day trial quota exhausted on `aiplatform.googleapis.com` | `0` |
| Vertex AI API disabled (`aiplatform.googleapis.com`) | `1,532.47 ms` | `auth` | Matched `gcp-vertex-api-disabled` (`Vertex AI API has not been used...`) | `0` |
| Expired GCP ADC (`invalid_grant`) | `1,494.47 ms` | `auth` | Matched `gcp-adc-expired` (expired/revoked ADC or refresh token) | `0` |
| Vertex IAM / region denied (`aiplatform.endpoints.predict`) | `1,491.29 ms` | `auth` | Matched `gcp-vertex-iam-or-location` (`roles/aiplatform.user` or region availability) | `0` |
| VPC Service Controls perimeter block | `1,467.90 ms` | `network` | Matched `gcp-vpc-sc-blocked` (VPC SC perimeter / org policy) | `0` |
| BigQuery `400 INVALID_ARGUMENT` | `1,546.96 ms` | `unknown` | Unclassified (BigQuery data-plane anti-false-positive guard) | `0` |
| BigQuery `403 Access Denied: BigQuery` | `1,501.14 ms` | `unknown` | Unclassified (BigQuery data-plane anti-false-positive guard) | `0` |

### Case M5: `get_ecosystem_status` (`scope: "project"`, `timezone: "Asia/Shanghai"`)
- **Latency**: `2,894.28 ms`, `isError: false`, `leaks: []`
- **Observed Result**:
  - `scope: "project"`, `session_count: 54`
  - `auth_context`: `{ active_auth_mode: "gcp_vertex_adc", active_channel_id: "gcp_vertex_adc", detected_modes: ["google_oauth", "gcp_vertex_adc"], detected_channels: ["google_oauth", "gcp_vertex_adc"], has_mixed_auth: true }` with mixed-auth isolation note
  - `overall_status: "operational"`

---

## Part B: Sandbox MCP Protocol Malformed Input Interference (`/tmp/agycraft-mcp-v021-e2e`)

- **Test Sequence**:
  1. `initialize` (`id: 1`) -> `serverInfo: { name: "agycraft-mcp", version: "0.2.1" }`
  2. Malformed JSON (`{invalid json`) -> ignored cleanly, process alive
  3. Blank line (`""`) -> ignored cleanly
  4. Missing `jsonrpc` field (`id: 2`) -> rejected cleanly
  5. Unknown method `unknown/method` (`id: 3`) -> JSON-RPC `-32601` (`Method not found`)
  6. Unknown tool `nonexistent_tool` (`id: 4`) -> `isError: true` (`MCP error -32602: Tool nonexistent_tool not found`)
  7. Invalid enum `analyze_token_usage({ window: "999d" })` (`id: 5`) -> `isError: true` (`Invalid enum value`)
  8. Recovery call `lookup_model_guide({ provider: "anthropic" })` (`id: 6`) -> `isError: undefined` (valid response with 4 Anthropic models)
- **Process Resilience**: `serverExited = false`.

---

## Part C: Sandbox Composite Fingerprint Invalidation & Rebuild (`/tmp/agycraft-mcp-v021-sync-test`)

- **Setup**: Pre-seeded `/tmp/agycraft-mcp-v021-sync-test/.agycraft/rollups/` with legacy `v: 2` `watermarks.json` (lacking composite fingerprint fields), `daily.json`, and `hourly/2026-12.json` (`999,999` synthetic tokens), then recorded one `gemini-4-hydrogen-tiered-high` event (`18,500` tokens) and invoked `analyze_token_usage` (`window: "7d"`, `scope: "global"`, `granularity: "daily"`) in writable mode against `MODELCRAFT_DATA_URL` serving `modelcraft-web/public/data/v1/`.
- **Observed Result**:
  - `daily.json` was removed during atomic rollup cleanup and never written to (`exists: false`).
  - `hourly/2026-12.json` was rebuilt cleanly with only the `18,500` recorded tokens (zero stale `999,999`-token leakage).
  - `watermarks.json` upgraded automatically to composite fingerprint format (`fingerprint: "0.2.1:0fa510a157f5:3c44babfc3b5"`, `pkg_version: "0.2.1"`, `models_fingerprint: "0fa510a157f5"`, `salt_fingerprint: "3c44babfc3b5"`).

---

## Part D: Zero-Code Dynamic Channel Extension E2E (`/tmp/agycraft-mcp-v2-e2e`)

- **Setup**: Served a copied `modelcraft-web/public/data/v1/` directory over local HTTP (`MODELCRAFT_DATA_URL`) with a custom `mock_enterprise_oidc` entry appended to `channels.json` (`auth_channels`, `env_presence_keys: ["MOCK_OIDC_ENABLED"]`, `error_signature_regexes: ["OIDC_TOKEN_EXPIRED_401", "oidc\\.mock-enterprise\\.internal"]`, custom `recommended_behaviors`), and started `dist/index.js` with `MOCK_OIDC_ENABLED=1`, `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-v2-e2e/.agycraft`, and `AGYCRAFT_BRAIN_DIR=none`.
- **Observed Result (zero source code changes required)**:
  - `diagnose_error` (`20.11 ms`) on `"401 OIDC_TOKEN_EXPIRED_401 from https://oidc.mock-enterprise.internal/v1/generate"`: resolved `auth_channel_analysis.resolved_channel = "mock_enterprise_oidc"`, `resolution_source = "error_signature"`, `isolation_commands = ["unset GEMINI_API_KEY"]`.
  - `get_saving_recommendations` (`12.29 ms`): reported `behavior_summary.auth_context.active_auth_mode = "mock_enterprise_oidc"`.
  - `get_ecosystem_status` (`3.26 ms`): reported `active_channel_id = "mock_enterprise_oidc"` and `detected_channels = ["google_oauth", "gcp_vertex_adc", "mock_enterprise_oidc"]`.
  - **Privacy Scan**: `0` leaks across all 22 CLI and MCP outputs.
