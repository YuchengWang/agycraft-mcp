# MCP End-to-End Test Environment Record (`v0.2.0`)

| Item | Recorded Value |
| :--- | :--- |
| **Target Repository** | `/home/ycwang/work/modelcraft/code/agycraft-mcp` |
| **Product Version** | `0.2.0` (`package.json` & MCP `initialize` `serverInfo.version`) |
| **Git Commit Hash** | `013e7b861ee4a7f43c302e3a85d7b708938548ba` (workspace includes `v0.2.0` changes rebuilt into `dist/index.js`, `182.10 KB`) |
| **Target Entrypoint** | `/home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js` |
| **Operating System** | `Linux ycwang-WorkStation 7.0.0-44-generic #44-Ubuntu SMP PREEMPT_DYNAMIC Fri Nov 6 02:38:04 UTC 2026 x86_64 GNU/Linux` |
| **Node.js Versions** | `v22.21.1` (primary runtime; `nvm` default kept at `v22.21.1`) & `v20.20.2` (verified on real Node 20.x runtime via `nvm use 20`) |
| **pnpm Version** | `10.27.0` |
| **Test Timestamps** | Initial E2E: `2026-12-02 07:26:31 +08:00` (Node 20.x: `2026-12-02 07:34:18–07:34:34 +08:00`); Final `v0.2.0` Gate & E2E Smoke: `2026-12-02 10:24:23–10:25:45 +08:00` |
| **Temporary Sandbox Directories** | `/tmp/agycraft-mcp-e2e-mcp`, `/tmp/agycraft-mcp-e2e-cli`, `/tmp/agycraft-mcp-e2e-verify`, `/tmp/agycraft-mcp-e2e-node20`, `/tmp/agycraft-mcp-v02-final-doc-check` |
| **Isolated Config Directory** | `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-mcp-v02-final-doc-check/.agycraft` (zero writes to `~/.config/agycraft`; automatically skips scanning global `~/.gemini/antigravity-cli/brain`) |
| **Offline Flag** | `AGYCRAFT_OFFLINE=1` (with local HTTP mock server for `preflight` live status checks) |
| **Test Driver** | Node.js `child_process.spawn` Stdio JSON-RPC 2.0 real protocol driver (`/tmp/agycraft-mcp-v02-final-doc-check/run_smoke.mjs`) |
