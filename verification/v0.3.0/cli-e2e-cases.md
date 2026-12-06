# CLI End-to-End Verification Cases (`v0.3.0` / `v0.3.1`)

All cases were executed against the compiled `dist/index.js` binary with `AGYCRAFT_READONLY=1` and isolated `AGYCRAFT_CONFIG_DIR` sandboxes.

| Case ID | Command | Expected Behavior | Observed Result | Verdict |
| :--- | :--- | :--- | :--- | :---: |
| `CLI-01` | `AGYCRAFT_CONFIG_DIR="$TMP_CFG" AGYCRAFT_READONLY=1 node dist/index.js doctor --json` | Returns structured JSON with runtime, CLI binary, `mcp_config.json`, and `settings.json` checks without mutating disk. | Returned valid JSON (`node_version: v22.21.1`, `gemini_cli_version: 0.43.0`, `agy_cli_version: 1.5.25`, `mcp_config_syntax_ok`, `mcp_server_count_ok`, `settings_syntax_ok`). | **PASS** |
| `CLI-02` | `AGYCRAFT_CONFIG_DIR="$TMP_CFG" AGYCRAFT_READONLY=1 node dist/index.js doctor --cost --window 7d --json` | Returns readonly cost audit JSON with channel isolation disclaimer and zero path/hash leaks. | Returned valid JSON (`window: "7d"`, `data_source: "memory_fallback"`, `auth_groups: []`, `by_model_auth: []`, `notes` confirming strict Shadow Cost vs GCP Spend isolation). | **PASS** |
