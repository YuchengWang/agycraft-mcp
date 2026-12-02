# `agycraft-mcp` (`v0.2.1`) CLI End-to-End Verification Cases

All CLI checks were executed against `/home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js` (`v0.2.1`) across two environments:
1. **Real Project (`MarketSightAI`)**: `cwd: /home/ycwang/work/marketsightai/code/MarketSightAI`, `AGYCRAFT_READONLY=1` (zero disk writes).
2. **Isolated Sandbox (`/tmp/agycraft-mcp-v021-e2e`)**: `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-v021-e2e/.agycraft`, `AGYCRAFT_BRAIN_DIR=none`.

---

## Part A: Real-Project CLI Verification (`MarketSightAI`, `AGYCRAFT_READONLY=1`)

### Case A1: `doctor --json`
- **Command**: `AGYCRAFT_READONLY=1 MODELCRAFT_DATA_URL=http://127.0.0.1:<port> node dist/index.js doctor --json` (serving `modelcraft-web/public/data/v1/`, uncleaned `~/.config/agycraft/`)
- **Exit Code**: `0`
- **Latency**: `700.74 ms`
- **Observed Result**:
  - `summary`: `{ ok: 11, warn: 1, error: 0, info: 2 }`
  - `auth_mixed_isolation`: `severity: "warn"`, `"Mixed auth channels detected (google_oauth, gcp_vertex_adc)"`, providing channel-specific isolation commands for both `google_oauth` and `gcp_vertex_adc`.
  - `cost_summary`: `severity: "ok"`, `"Cost summary (5h: 1033 reqs | 24h: 2754 reqs)"`, strictly isolating `Shadow Cost (Shared Quota Pressure)` (`~$29.12 equiv` 5h / `~$51.25 equiv` 24h), `Estimated GCP / API Spend` (`~$15.32 est.` 24h), and `Unattributed Est.` (`~$0.09 est.`), with zero false positives under legacy disk caches.
  - **Privacy Scan**: `0` plaintext home paths, `0` emails, `0` secret values, `0` `session_hash` / `project_hash` fields.

### Case A2: `doctor --cost --window 7d --json`
- **Command**: `AGYCRAFT_READONLY=1 MODELCRAFT_DATA_URL=http://127.0.0.1:<port> node dist/index.js doctor --cost --window 7d --json` (without running `clear-local-data`)
- **Exit Code**: `0`
- **Latency**: `243.75 ms`
- **Observed Result**:
  - `total_requests`: `41,335`, `total_tokens`: `2,984,707,544`
  - `auth_groups` (strictly isolated, never summed together):
    - `google_oauth` (`Shadow Cost (Shared Quota Pressure)`): `39,512` reqs, `2,880,033,945` tokens, `~$679.5985` equiv, saved `~$3,761.4206`
    - `gcp_adc` (`Estimated GCP / API Spend`): `674` reqs, `104,655,599` tokens, `~$15.3246` est., saved `~$143.9198`
    - `unknown` (`Unattributed Est.`): `1,149` reqs, `18,000` tokens, `~$0.09` est.
  - `by_model_auth` (`7` rows, Canonical Model x Auth Mode):
    - **`unknown` rows in `by_model_auth`**: **`0` rows (`0` requests, `0` tokens)** — composite fingerprint mismatch automatically ignored stale pre-`v0.2.1` rollup caches and isolated 0-token legacy `v1` `usage.jsonl` hook events without requiring `clear-local-data`.
  - **Privacy Scan**: `0` `session_hash`, `0` `project_hash`, `0` home paths, `0` emails.

### Case A3: `doctor --cost --window 24h`
- **Command**: `AGYCRAFT_READONLY=1 node dist/index.js doctor --cost --window 24h`
- **Exit Code**: `0`
- **Latency**: `168.44 ms`
- **Observed Result**:
  - `Shadow Cost [google_oauth]`: `~$55.5799 equiv` (`2,458` reqs, `191,180,194` tokens, saved `~$237.9405`)
  - `Estimated GCP / API Spend [gcp_adc]`: `~$7.4221 est.` (`264` reqs, `30,275,160` tokens, saved `~$39.3600`)
  - `Unattributed Est. [unknown]`: `~$0.0900 est.` (`1` reqs, `18,000` tokens)
  - Explicit deprecation footer: `Deprecated/removed model(s) in window: gemini-3.8-flash -> gemini-4-hydrogen.`

### Case A4: `preflight --json` & `setup`
- **`preflight --json`**:
  - **Exit Code**: `0` (`77.91 ms`)
  - **Result**: `ok: true`, `overall_status: "operational"`, `active_incidents_count: 0`, `degraded_surfaces: []`, `flagged_sources: []`.
- **`setup`**:
  - **Exit Code**: `0` (`67.45 ms`)
  - **Result**: Printed non-destructive AGY Hook, Gemini CLI OTel (`logPrompts: false`), and sandbox isolation (`AGYCRAFT_CONFIG_DIR`) snippets without modifying any files.

---

## Part B: Isolated Sandbox CLI Verification (`/tmp/agycraft-mcp-v021-e2e`)

### Case B1: `doctor` & `doctor --json`
- **Command**: `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-v021-e2e/.agycraft AGYCRAFT_BRAIN_DIR=none node dist/index.js doctor --json`
- **Exit Code**: `0` (`696.81 ms`)
- **Result**: Clean execution with zero writes to `~/.config/agycraft` and zero scans of global brain transcripts.

### Case B2: `record` (Whitelist & Secret Stripping)
- **Payloads**: 3 piped JSON records (`gemini-3-8-flash-medium` on `google_oauth` with injected `prompt`, `email`, `api_key`, `file_path`; `gemini-4-hydrogen-tiered-high` on `gcp_adc`; `MODEL_TIER_FLASH_LITE` on `google_oauth`).
- **Exit Codes**: `[0, 0, 0]`
- **Result**:
  - `usage.jsonl` lines: `3`
  - Secret scan on `usage.jsonl`: `has_secrets = false` (all injected `prompt`, `email`, `api_key`, and raw `file_path` / `workspace_dir` values were stripped; `session_id` and `workspace_dir` were one-way salted-SHA256 hashed).

### Case B3: `doctor --cost --json` & `doctor --cost --window 7d`
- **Exit Code**: `0` (`71.65 ms`)
- **Result**:
  - `total_requests`: `3`, `total_tokens`: `121,200`
  - `auth_groups`: `google_oauth` (`2` reqs, `25,000` tokens, `~$0.0257`) strictly isolated from `gcp_adc` (`1` req, `96,200` tokens, `~$0.0874`).
  - `by_model_auth`: `gemini-4-hydrogen` (`gcp_adc`), `gemini-3.8-flash` (`google_oauth`, `deprecated` -> `gemini-4-hydrogen`), `gemini-3.5-flash-lite` (`google_oauth`, mapped from `MODEL_TIER_FLASH_LITE`).

### Case B4: `preflight --json` Against Local HTTP Mock Server
| Sub-Case | Mock Payload | Exit Code | Latency | Observed `reasons` |
| :--- | :--- | :---: | :---: | :--- |
| `operational` | `overall_status: "operational"`, no incidents | `0` | `77.78 ms` | `[]` |
| `degraded` | `overall_status: "degraded"` | `1` | `79.31 ms` | `['overall_status is "degraded" (expected "operational")']` |
| `incident` | `active_incidents: [{ id: "inc-1", title: "Elevated 503s" }]` | `1` | `75.70 ms` | `['1 active incident(s) reported: Elevated 503s']` |
| `rate_limit_429` | `sources_checked: [{ id: "src-1", http_status: 429 }]` | `1` | `78.53 ms` | `['source "src-1" reported HTTP 429']` |
| `conn_refused` | Closed local socket | `1` | `73.62 ms` | `['Failed to fetch status.json: fetch failed']` |

### Case B5: `clear-local-data`
- **Command**: `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-v021-e2e/.agycraft node dist/index.js clear-local-data`
- **Exit Code**: `0`
- **Result**: Removed all local data inside `/tmp/agycraft-mcp-v021-e2e/.agycraft` (`remaining: []`), leaving `~/.config/agycraft` untouched.
