# MCP Server End-to-End Cases (`v0.3.2`)

## Stdio JSON-RPC Smoke Check
- **Env**: `AGYCRAFT_READONLY=1 AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-v032`
- **Command**: `node dist/index.js` (stdio batch: `initialize`, `tools/list`, `tools/call` -> `get_ecosystem_status`)
- **Result**: Exit `0`, wall-clock **`464.15 ms`**, stdout `28,828` bytes, stderr `0` bytes.
- **Observed `initialize` response**:
  ```json
  {"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"agycraft-mcp","version":"0.3.2"}},"jsonrpc":"2.0","id":1}
  ```
- **Observed `tools/list`**: `5` tools registered:
  - `analyze_token_usage`
  - `get_saving_recommendations`
  - `diagnose_error`
  - `lookup_model_guide`
  - `get_ecosystem_status`
- **Observed `tools/call` (`get_ecosystem_status`)**: Returned `18,449`-byte JSON payload without `isError` (`overall_status: "operational"`, `active_auth_mode: "gcp_vertex_adc"`).
