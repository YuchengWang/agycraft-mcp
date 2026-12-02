# MCP End-to-End Test Environment Record (`v0.2.1`)

| Item | Recorded Value |
| :--- | :--- |
| **Target Repository** | `/home/ycwang/work/modelcraft/code/agycraft-mcp` |
| **Product Version** | `0.2.1` (`package.json` & MCP `initialize` `serverInfo.version`) |
| **Base Commit** | `d2c02a6` (workspace includes `v0.2.1` + V2 `ChannelRegistry` / 4-channel auth isolation built into `dist/index.js`, `257.94 KB`) |
| **Target Entrypoint** | `/home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js` |
| **Operating System** | `Linux x86_64` (Ubuntu 24.04 / Kernel `7.0.0-44-generic`) |
| **Node.js Versions** | `v22.21.1` (primary runtime) & `v20.20.2` (verified via `nvm use 20`) |
| **pnpm Version** | `10.27.0` |
| **Unit Test Gate** | **94/94 passed** across 8 test files (`channels-v2.test.ts` included) on both `v22.21.1` (`5.14s`) and `v20.20.2` (`5.22s`) |
| **Test Timestamp** | `2026-12-02T13:29:00+08:00` – `2026-12-02T13:33:00+08:00` |
| **Real-Project Read-Only Target** | `/home/ycwang/work/marketsightai/code/MarketSightAI` (`AGYCRAFT_READONLY=1`, zero disk writes, uncleaned `~/.config/agycraft/` with `MODELCRAFT_DATA_URL` pointing to `modelcraft-web/public/data/v1/`) |
| **Isolated Sandbox Directory** | `/tmp/agycraft-mcp-v021-e2e`, `/tmp/agycraft-mcp-v021-sync-test`, & `/tmp/agycraft-mcp-v2-e2e` (`AGYCRAFT_CONFIG_DIR=.../.agycraft`, `AGYCRAFT_BRAIN_DIR=none`) |
| **Test Drivers** | Node.js `child_process` Stdio JSON-RPC 2.0 driver & local HTTP static server (`modelcraft-web/public/data/v1/`, including `channels.json`) |
