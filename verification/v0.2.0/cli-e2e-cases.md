# `agycraft-mcp` v0.2.0 CLI & Sandbox End-to-End Test Report (`cli-e2e-cases.md`)

- **Target Binary**: `/home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js` (`v0.2.0`)
- **Test Sandbox**: `/tmp/agycraft-mcp-e2e-cli`
- **Isolated Config**: `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft` (`~/.config/agycraft` was never touched; its file timestamps remained `Nov 26`)
- **Test Date**: `2026-12-02` (UTC `2026-12-01T23:25:40Z` – `2026-12-01T23:26:41Z`)
- **Overall Verdict**: **All 6 categories / 19 sub-cases PASSED**

| Case ID | Test Scenario | Exit Code | Duration (ms) | Verdict |
| :--- | :--- | :---: | :---: | :---: |
| Case 1A | Clean Sandbox `doctor` | `0` | `683` | **PASS** |
| Case 1B | Clean Sandbox `doctor --json` | `0` | `690` | **PASS** |
| Case 1C-1 | Interference: Corrupted `.gemini/settings.json` (invalid JSON) + `DUMMY_TEST_API_KEY` | `0` | `~690` | **PASS** |
| Case 1C-2 | Interference: `.gemini/settings.json` mixing `url` and `httpUrl` + `GEMINI_API_KEY` | `0` | `691` | **PASS** |
| Case 2 | `setup` non-destructive output & project-scoped sandbox isolation snippets | `0` | `64` | **PASS** |
| Case 3A (text/json) | `preflight` / `preflight --json`: Local Mock `operational` | `0` / `0` | `74` / `78` | **PASS** |
| Case 3B-1 (text/json) | `preflight` / `preflight --json`: Local Mock `overall_status: "degraded"` | `1` / `1` | `77` / `78` | **PASS** |
| Case 3B-2 (json) | `preflight --json`: Local Mock non-empty `active_incidents` | `1` | `76` | **PASS** |
| Case 3C-1 (text/json) | `preflight` / `preflight --json`: Local Mock `sources_checked` with `http_status: 429` | `1` / `1` | `78` / `76` | **PASS** |
| Case 3C-2 (json) | `preflight --json`: Local Mock `sources_checked` with `http_status: 503` | `1` | `76` | **PASS** |
| Case 3D-1 (text) | `preflight`: Local Mock HTTP `403 Forbidden` | `1` | `75` | **PASS** |
| Case 3D-2 (json) | `preflight --json`: Local Mock HTTP `500 Internal Server Error` | `1` | `76` | **PASS** |
| Case 3D-3 (text/json) | `preflight` / `preflight --json`: Closed local port (`ECONNREFUSED`) | `1` / `1` | `75` / `73` | **PASS** |
| Case 4A | `record` stdin whitelist filtering & sensitive field stripping | `0` | `532` | **PASS** |
| Case 4B | `clear-local-data` sandbox cleanup of `usage.jsonl` / `.salt` / `cache` | `0` | `65` | **PASS** |
| Case 5 | Final gate `pnpm typecheck && pnpm test && pnpm build` (`65/65` tests) on Node `v22.21.1` & `v20.20.2` | `0` | `1930` / `2100` | **PASS** |
| Case 6 | Final sandbox (`/tmp/agycraft-mcp-v02-final-doc-check`): `doctor --json`, `preflight`, `record` (`project_hash`), `clear-local-data` (`rollups/`) | `0` / `1` | `63.4–690.54` | **PASS** |

---

## Case 1: Clean Sandbox `doctor` & Interference Injection

### Case 1A: Clean Sandbox `doctor`

- **Command**:
  ```bash
  cd /tmp/agycraft-mcp-e2e-cli
  AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js doctor
  ```
- **Interference Condition**: Fresh empty sandbox directory `/tmp/agycraft-mcp-e2e-cli` (no `.geminiignore`, no `.gemini/settings.json`).
- **Expected Behavior**: Exit code `0`, Node.js 22+ check reports `ok`, and a `WARN` is emitted for missing `.geminiignore` with a recommended template.
- **Actual Result**: `EXIT_CODE=0`, `DURATION_MS=683`
- **Actual stdout**:
  ```text
  agycraft-mcp doctor (100% local, zero secret values inspected)
  ================================================================
  [OK] Node.js v22.21.1
       Node 22+ runtime detected.
  [OK] Gemini CLI detected (0.43.0)
       Gemini CLI binary is reachable.
  [OK] Antigravity CLI detected (1.5.21)
       Antigravity CLI binary is reachable.
  [OK] mcp_config.json JSON syntax valid
       Parsed cleanly.
  [OK] Mounted MCP server count healthy (2)
       2 configured MCP server(s).
  [OK] settings.json JSON syntax valid
       Parsed cleanly.
  [OK] Auth environment variables checked (boolean presence only)
       GEMINI_API_KEY/GOOGLE_API_KEY set: false, GOOGLE_CLOUD_PROJECT set: false.
  [INFO] Detected 4 shell env var(s) matching *TOKEN*/*KEY*/*SECRET*
       Gemini CLI & AGY sanitize/strip *TOKEN*/*KEY*/*SECRET* env vars from child MCP servers by default (values not inspected).
       Fix: If an MCP server requires a specific variable, pass it explicitly in that server's `env` block in mcp_config.json / settings.json.
  [OK] No proxy/SSL misconfiguration detected
       Direct HTTPS connection environment.
  [WARN] Missing .geminiignore in current workspace
       Without .geminiignore, lockfiles and build outputs can bloat context and trigger 504 timeouts or quota burn.
       Fix: Create a `.geminiignore` file using the recommended template below.
  [OK] Global rules size healthy (~0 tokens across 1 file(s))
       Baseline instruction overhead is lean.
  [INFO] Git safety guardrail template available
       Add the non-destructive Git safety snippet below to GEMINI.md / AGENTS.md to prevent accidental force-pushes or hard resets.

  Summary: 9 ok, 1 warn, 0 error, 2 info
  ```
- **Verdict**: **PASS**

### Case 1B: Clean Sandbox `doctor --json`

- **Command**:
  ```bash
  cd /tmp/agycraft-mcp-e2e-cli
  AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js doctor --json
  ```
- **Expected Behavior**: Valid JSON output with `node_version` at `severity: "ok"`, `geminiignore_check` at `severity: "warn"`, and `summary` equal to `ok: 9, warn: 1, error: 0, info: 2`.
- **Actual Result**: `EXIT_CODE=0`, `DURATION_MS=690`
- **Actual stdout (core fields excerpt)**:
  ```json
  {
    "generated_at": "2026-12-01T23:25:42.684Z",
    "node_version": "v22.21.1",
    "checks": [
      {
        "id": "node_version",
        "category": "runtime",
        "severity": "ok",
        "title": "Node.js v22.21.1",
        "detail": "Node 22+ runtime detected."
      },
      {
        "id": "geminiignore_check",
        "category": "context_hygiene",
        "severity": "warn",
        "title": "Missing .geminiignore in current workspace",
        "detail": "Without .geminiignore, lockfiles and build outputs can bloat context and trigger 504 timeouts or quota burn.",
        "fix_hint": "Create a `.geminiignore` file using the recommended template below."
      }
    ],
    "summary": {
      "ok": 9,
      "warn": 1,
      "error": 0,
      "info": 2
    }
  }
  ```
- **Verdict**: **PASS**

### Case 1C-1: Corrupted `.gemini/settings.json` (Invalid JSON) + Dummy `*API_KEY*` Env Var

- **Command**:
  ```bash
  cat <<'EOF' > /tmp/agycraft-mcp-e2e-cli/.gemini/settings.json
  {
    "mcpServers": {
      "broken": {
        "url": "https://example.com/sse",
        "httpUrl": "https://example.com/http"
      }
    },
    broken_json_here
  EOF

  DUMMY_TEST_API_KEY="sk-dummy-secret-value-1234567890" \
    AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js doctor --json
  ```
- **Expected Behavior**: Accurately reports `settings_syntax_error` (`severity: "error"`), increments the detected `*KEY*` env var count, and **never leaks** `sk-dummy-secret-value-1234567890`.
- **Actual Result**: `EXIT_CODE=0`
- **Actual stdout (key check items)**:
  ```json
  {
    "id": "settings_syntax_error",
    "category": "mcp_config",
    "severity": "error",
    "title": "Invalid JSON syntax in settings.json",
    "detail": "Parse error: Expected double-quoted property name in JSON at position 133 (line 8 column 3)",
    "fix_hint": "Validate trailing commas, quotes, and braces with `jq . <file>`."
  },
  {
    "id": "env_stripping_warning",
    "category": "auth_env",
    "severity": "info",
    "title": "Detected 5 shell env var(s) matching *TOKEN*/*KEY*/*SECRET*",
    "detail": "Gemini CLI & AGY sanitize/strip *TOKEN*/*KEY*/*SECRET* env vars from child MCP servers by default (values not inspected)."
  }
  ```
  `summary`: `{"ok": 8, "warn": 1, "error": 1, "info": 3}`; `sk-dummy-secret-value-1234567890` never appeared in stdout.
- **Verdict**: **PASS**

### Case 1C-2: `.gemini/settings.json` Mixing `url` and `httpUrl` + `GEMINI_API_KEY` Injection

- **Command**:
  ```bash
  cat <<'EOF' > /tmp/agycraft-mcp-e2e-cli/.gemini/settings.json
  {
    "mcpServers": {
      "mixed-transport": {
        "url": "https://example.com/sse",
        "httpUrl": "https://example.com/http"
      }
    }
  }
  EOF

  GEMINI_API_KEY="sk-dummy-gemini-secret-xyz-9999" \
  DUMMY_TEST_API_KEY="sk-dummy-secret-value-1234567890" \
    AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js doctor --json
  ```
- **Expected Behavior**: Accurately reports `mcp_transport_conflict_mixed-transport` (`severity: "error"`); `auth_env_boolean_ok` prints only boolean presence `GEMINI_API_KEY/GOOGLE_API_KEY set: true` with **zero secret value leakage**.
- **Actual Result**: `EXIT_CODE=0`, `DURATION_MS=691`
- **Actual stdout (key check items)**:
  ```json
  {
    "id": "mcp_transport_conflict_mixed-transport",
    "category": "mcp_config",
    "severity": "error",
    "title": "MCP server \"mixed-transport\" sets both \"url\" and \"httpUrl\"",
    "detail": "Use 'url' for SSE transport OR 'httpUrl' for Streamable HTTP, never both.",
    "fix_hint": "Remove one of 'url' or 'httpUrl' in mcpServers.mixed-transport and verify with `gemini mcp list`."
  },
  {
    "id": "auth_env_boolean_ok",
    "category": "auth_env",
    "severity": "ok",
    "title": "Auth environment variables checked (boolean presence only)",
    "detail": "GEMINI_API_KEY/GOOGLE_API_KEY set: true, GOOGLE_CLOUD_PROJECT set: false."
  },
  {
    "id": "env_stripping_warning",
    "category": "auth_env",
    "severity": "info",
    "title": "Detected 6 shell env var(s) matching *TOKEN*/*KEY*/*SECRET*",
    "detail": "Gemini CLI & AGY sanitize/strip *TOKEN*/*KEY*/*SECRET* env vars from child MCP servers by default (values not inspected)."
  }
  ```
  `summary`: `{"ok": 11, "warn": 1, "error": 1, "info": 2}`; zero plaintext secret values appeared in stdout.
- **Verdict**: **PASS**

---

## Case 2: `setup` & Project-Scoped Sandbox Isolation Verification

- **Command**:
  ```bash
  cd /tmp/agycraft-mcp-e2e-cli
  AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js setup
  ```
- **Expected Behavior**:
  1. Exit code `0`, without automatically modifying any config files (non-destructive).
  2. Output includes `gemini mcp add --scope project --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp`.
  3. Output includes `agy mcp add --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp`.
  4. Output includes top-level `"toolPermission": "proceed-in-sandbox"` example and explanatory note.
  5. Section 3 displays the sandbox-isolated local log path `/tmp/agycraft-mcp-e2e-cli/.agycraft/usage.jsonl`.
- **Actual Result**: `EXIT_CODE=0`, `DURATION_MS=64`
- **Actual stdout (Sections 3–4 excerpt)**:
  ```text
     Whitelisted numeric records are stored locally at: /tmp/agycraft-mcp-e2e-cli/.agycraft/usage.jsonl
  ...
  4. (Optional) Project-Scoped Sandbox Isolation (zero global ~/.config/agycraft writes):
     Set AGYCRAFT_CONFIG_DIR to isolate usage.jsonl, .salt, and cache/ inside your repo/sandbox:
       export AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft

     CLI one-liners:
       Gemini CLI (supports --scope project):
         gemini mcp add --scope project --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp
       Antigravity CLI:
         agy mcp add --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp

     Example sandboxed settings.json / mcp_config.json:
  {
    "mcpServers": {
      "agycraft": {
        "command": "npx",
        "args": [
          "-y",
          "agycraft-mcp"
        ],
        "env": {
          "AGYCRAFT_CONFIG_DIR": "./sandbox_repo/.agycraft"
        }
      }
    },
    "toolPermission": "proceed-in-sandbox"
  }
     Note: "toolPermission": "proceed-in-sandbox" is an Antigravity top-level settings.json
     permission field (sibling to "mcpServers"). `agy mcp add` / `gemini mcp add` do not
     write this field automatically; add it manually at the top level if needed.
  ```
- **Verdict**: **PASS**

---

## Case 3: `preflight` End-to-End Gate Tests (Local HTTP Mock Server)

Using standalone script `/tmp/agycraft-mcp-e2e-cli/run_preflight_e2e.mjs` to start a temporary local HTTP server on `127.0.0.1:40619` and point `MODELCRAFT_STATUS_URL` to each mock route, running both `preflight` and `preflight --json`.

### Scenario A: Healthy `operational` (Expected exit `0`)

- **Measured Results**:
  - `preflight`: `EXIT_CODE=0`, `DURATION_MS=74`
    ```text
    agycraft-mcp preflight (http://127.0.0.1:40619/operational)
    ================================================================
    Status: [PASS] overall_status=operational active_incidents=0
    All surfaces operational; no active incidents or 429/503 source errors.
    ```
  - `preflight --json`: `EXIT_CODE=0`, `DURATION_MS=78`
    ```json
    {
      "ok": true,
      "exit_code": 0,
      "url": "http://127.0.0.1:40619/operational",
      "checked_at": "2026-12-01T23:26:28.315Z",
      "overall_status": "operational",
      "active_incidents_count": 0,
      "degraded_surfaces": [],
      "flagged_sources": [],
      "reasons": []
    }
    ```
- **Verdict**: **PASS**

### Scenario B: `overall_status: "degraded"` or Non-Empty `active_incidents` (Expected exit `1`)

- **Scenario B1 (`overall_status: "degraded"`)**:
  - `preflight`: `EXIT_CODE=1`, `DURATION_MS=77`
    ```text
    agycraft-mcp preflight (http://127.0.0.1:40619/degraded)
    ================================================================
    Status: [FAIL] overall_status=degraded active_incidents=0
    Blocking checks:
      - overall_status is "degraded" (expected "operational")
    ```
  - `preflight --json`: `EXIT_CODE=1`, `DURATION_MS=78`
    ```json
    {
      "ok": false,
      "exit_code": 1,
      "url": "http://127.0.0.1:40619/degraded",
      "checked_at": "2026-12-01T23:26:28.471Z",
      "overall_status": "degraded",
      "active_incidents_count": 0,
      "degraded_surfaces": [],
      "flagged_sources": [],
      "reasons": [
        "overall_status is \"degraded\" (expected \"operational\")"
      ]
    }
    ```
- **Scenario B2 (Non-empty `active_incidents`)**:
  - `preflight --json`: `EXIT_CODE=1`, `DURATION_MS=76`
    ```json
    {
      "ok": false,
      "exit_code": 1,
      "url": "http://127.0.0.1:40619/incidents",
      "checked_at": "2026-12-01T23:26:28.548Z",
      "overall_status": "operational",
      "active_incidents_count": 1,
      "degraded_surfaces": [],
      "flagged_sources": [],
      "reasons": [
        "1 active incident(s) reported: Elevated 504 gateway timeouts"
      ]
    }
    ```
- **Verdict**: **PASS**

### Scenario C: `sources_checked` Containing `http_status: 429` or `503` (Expected exit `1`)

- **Scenario C1 (`http_status: 429`)**:
  - `preflight`: `EXIT_CODE=1`, `DURATION_MS=78`
    ```text
    agycraft-mcp preflight (http://127.0.0.1:40619/rate-limit-429)
    ================================================================
    Status: [FAIL] overall_status=operational active_incidents=0
    Blocking checks:
      - source "unknown" reported HTTP 429
    ```
  - `preflight --json`: `EXIT_CODE=1`, `DURATION_MS=76`
    ```json
    {
      "ok": false,
      "exit_code": 1,
      "url": "http://127.0.0.1:40619/rate-limit-429",
      "checked_at": "2026-12-01T23:26:28.702Z",
      "overall_status": "operational",
      "active_incidents_count": 0,
      "degraded_surfaces": [],
      "flagged_sources": [
        {
          "id": "unknown",
          "http_status": 429,
          "error": null
        }
      ],
      "reasons": [
        "source \"unknown\" reported HTTP 429"
      ]
    }
    ```
- **Scenario C2 (`http_status: 503`)**:
  - `preflight --json`: `EXIT_CODE=1`, `DURATION_MS=76`
    ```json
    {
      "ok": false,
      "exit_code": 1,
      "url": "http://127.0.0.1:40619/unavailable-503",
      "checked_at": "2026-12-01T23:26:28.778Z",
      "overall_status": "operational",
      "active_incidents_count": 0,
      "degraded_surfaces": [],
      "flagged_sources": [
        {
          "id": "unknown",
          "http_status": 503,
          "error": null
        }
      ],
      "reasons": [
        "source \"unknown\" reported HTTP 503"
      ]
    }
    ```
- **Verdict**: **PASS**

### Scenario D: Non-200 HTTP Status (`403` / `500`) & Unreachable Port (`ECONNREFUSED`) (Expected exit `1`)

- **Scenario D1 (`HTTP 403`)**:
  - `preflight`: `EXIT_CODE=1`, `DURATION_MS=75`
    ```text
    agycraft-mcp preflight (http://127.0.0.1:40619/http-403)
    ================================================================
    Status: [FAIL] overall_status=unknown active_incidents=0
    Blocking checks:
      - Failed to fetch status.json (HTTP 403 Forbidden)
    ```
- **Scenario D2 (`HTTP 500`)**:
  - `preflight --json`: `EXIT_CODE=1`, `DURATION_MS=76`
    ```json
    {
      "ok": false,
      "exit_code": 1,
      "url": "http://127.0.0.1:40619/http-500",
      "checked_at": "2026-12-01T23:26:28.930Z",
      "overall_status": "unknown",
      "active_incidents_count": 0,
      "degraded_surfaces": [],
      "flagged_sources": [],
      "reasons": [
        "Failed to fetch status.json (HTTP 500 Internal Server Error)"
      ],
      "error": "HTTP 500 Internal Server Error"
    }
    ```
- **Scenario D3 (`ECONNREFUSED` after closing port)**:
  - `preflight`: `EXIT_CODE=1`, `DURATION_MS=75`
    ```text
    agycraft-mcp preflight (http://127.0.0.1:40619/operational)
    ================================================================
    Status: [FAIL] overall_status=unknown active_incidents=0
    Blocking checks:
      - Failed to fetch status.json: fetch failed
    ```
  - `preflight --json`: `EXIT_CODE=1`, `DURATION_MS=73`
    ```json
    {
      "ok": false,
      "exit_code": 1,
      "url": "http://127.0.0.1:40619/operational",
      "checked_at": "2026-12-01T23:26:29.080Z",
      "overall_status": "unknown",
      "active_incidents_count": 0,
      "degraded_surfaces": [],
      "flagged_sources": [],
      "reasons": [
        "Failed to fetch status.json: fetch failed"
      ],
      "error": "fetch failed"
    }
    ```
- **Verdict**: **PASS**

---

## Case 4: `record` Whitelist & `clear-local-data` End-to-End Loop

### Case 4A: `record` stdin Sensitive Field Stripping

- **Command**:
  ```bash
  printf '%s\n' '{
    "provider": "google",
    "product": "antigravity-cli",
    "session_id": "sess-e2e-secret-001",
    "model": "gemini-2.5-pro",
    "input_tokens": 1234,
    "output_tokens": 567,
    "context_used_pct": 18.5,
    "tool_calls": 3,
    "turn_index": 2,
    "error_code": null,
    "prompt": "SENSITIVE_PROMPT_DO_NOT_RECORD_secret_token_xyz",
    "email": "sensitive-user@example.com",
    "file_path": "/home/ycwang/.ssh/id_rsa",
    "api_key": "sk-sensitive-api-key-999",
    "code": "console.log(\"secret\")"
  }' | AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js record
  ```
- **Actual Result**: `EXIT_CODE=0`, `DURATION_MS=532`
- **Actual Written Content in `/tmp/agycraft-mcp-e2e-cli/.agycraft/usage.jsonl`**:
  ```json
  {"v":1,"ts":"2026-12-01T23:26:36.046Z","provider":"google","product":"agy","session_hash":"8d75419843db","model":"gemini-2.5-pro","input_tokens":1234,"output_tokens":567,"context_used_pct":18.5,"tool_calls":3,"turn_index":2,"error_code":null}
  ```
- **Verification**:
  - `session_id` was one-way salted and hashed to `session_hash: "8d75419843db"`.
  - All 5 sensitive fields (`prompt`, `email`, `file_path`, `api_key`, `code`) were completely stripped (`grep` check: `LEAK_DETECTED=false`).
  - File permissions are strictly `0600` (`-rw-------`).
- **Verdict**: **PASS**

### Case 4B: `clear-local-data` Sandbox Cleanup

- **Command**:
  ```bash
  mkdir -p /tmp/agycraft-mcp-e2e-cli/.agycraft/cache
  echo '{"cached":true}' > /tmp/agycraft-mcp-e2e-cli/.agycraft/cache/status.json
  AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-cli/.agycraft \
    node /home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js clear-local-data
  ```
- **Actual Result**: `EXIT_CODE=0`, `DURATION_MS=65`
- **Actual stdout**:
  ```text
  Cleared local agycraft data (3 path(s) processed).
  ```
- **Post-Cleanup Directory Check**:
  - `ls -la /tmp/agycraft-mcp-e2e-cli/.agycraft/` showed `total 0` (`usage.jsonl`, `.salt`, and `cache/` all removed).
  - `ls -la ~/.config/agycraft` confirmed global directory timestamps remained `Nov 26`, completely untouched.
- **Verdict**: **PASS**

---

## Case 5: Static Typecheck & Full Unit Test Gate (`pnpm typecheck && pnpm test && pnpm build`)

- **Command**:
  ```bash
  pnpm typecheck && pnpm test && pnpm build
  ```
- **Actual Result (`Node v22.21.1`)**: `EXIT_CODE=0`
- **Key Output**:
  ```text
  > agycraft-mcp@0.2.0 typecheck
  > tsc --noEmit

  > agycraft-mcp@0.2.0 test
  > vitest run

   ✓ tests/remote.test.ts (3 tests) 9ms
   ✓ tests/cli.test.ts (6 tests) 8ms
   ✓ tests/collectors.test.ts (10 tests) 20ms
   ✓ tests/privacy.test.ts (11 tests) 24ms
   ✓ tests/analyzers.test.ts (20 tests) 21ms
   ✓ tests/rollups.test.ts (6 tests) 90ms
   ✓ tests/server.test.ts (9 tests) 1632ms

   Test Files  7 passed (7)
        Tests  65 passed (65)
     Duration  1.93s
  ```
  `tsup`: ESM `dist/index.js` (`182.10 KB`, `13ms`) + DTS `dist/index.d.ts` (`73.00 B`, `738ms`) built cleanly.
- **Real Node 20.x Full Gate (`Node v20.20.2`)**:
  - **Runtime Setup**: `source ~/.nvm/nvm.sh && nvm use 20` (`v20.20.2`, `pnpm 10.27.0`; `nvm` default kept at `v22.21.1`).
  - **`pnpm typecheck && pnpm test && pnpm build`**: `EXIT_CODE=0`
    - `tsc --noEmit`: passed
    - `vitest run`: `Test Files 7 passed (7)`, `Tests 65 passed (65)`, `Duration 2.10s` (`remote.test.ts` 3, `cli.test.ts` 6, `collectors.test.ts` 10, `privacy.test.ts` 11, `analyzers.test.ts` 20, `rollups.test.ts` 6, `server.test.ts` 9)
    - `tsup`: ESM `dist/index.js` (`182.10 KB`, `14ms`) + DTS `dist/index.d.ts` (`73.00 B`, `769ms`) built cleanly
  - **Sandbox `doctor --json` (`/tmp/agycraft-mcp-e2e-node20`)**:
    - Command: `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-e2e-node20/.agycraft AGYCRAFT_OFFLINE=1 node dist/index.js doctor --json` -> `EXIT_CODE=0`
    - `node_version`: `"v20.20.2"`; `checks[id="node_version"]`: `severity: "ok"`, `title: "Node.js v20.20.2"`, `detail: "Node 20+ runtime supported (Node 22+ LTS recommended for latest Gemini CLI)."` (no `warn`)
    - `summary`: `{ "ok": 8, "warn": 1, "error": 0, "info": 3 }` (`warn: 1` is missing `.geminiignore`)
  - **`preflight --help`**: `EXIT_CODE=0`, outputs `MODELCRAFT_STATUS_URL`, `MODELCRAFT_DATA_URL`, and exit code contract.
- **Verdict**: **PASS**

---

## Case 6: Final Release Verification Sandbox (`/tmp/agycraft-mcp-v02-final-doc-check`)

- **Command**: `node /tmp/agycraft-mcp-v02-final-doc-check/run_smoke.mjs` (plus async `preflight` mock check) under `Node v22.21.1` with `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-v02-final-doc-check/.agycraft` and `AGYCRAFT_OFFLINE=1`.
- **Actual Results**:
  - `doctor --json`: `EXIT_CODE=0`, `690.54 ms`, `summary: { ok: 9, warn: 1, error: 0, info: 2 }`, `node_version: "v22.21.1"` (`severity: "ok"`).
  - `setup`: `EXIT_CODE=0`, `66.06 ms`, includes `AGYCRAFT_CONFIG_DIR` sandbox isolation snippet.
  - `preflight --json` (async local HTTP mock):
    - `/operational`: `EXIT_CODE=0`, `77.49 ms`, `ok: true`, `overall_status: "operational"`.
    - `/degraded` (`active_incidents: 1`, `http_status: 503`): `EXIT_CODE=1`, `76.43 ms`, `ok: false`.
  - `record` (with `workspace_dir`, `auth_mode`, `prompt`, `api_key`): `EXIT_CODE=0`, `65.87 ms`; hashed `workspace_a` -> `project_hash: "55ea5efebc58"`, `workspace_b` -> `project_hash: "ffd2057e564b"`, stripped `prompt` and `api_key`, file mode `600`.
  - `clear-local-data`: `EXIT_CODE=0`, `63.40 ms`, stdout: `Cleared local agycraft data (4 path(s) processed).` (cleaned `usage.jsonl`, `.salt`, `cache/`, and `rollups/`).
- **Verdict**: **PASS**
