# MCP End-to-End Test Environment Record (`v0.3.0` / `v0.3.1`)

| Item | Recorded Value |
| :--- | :--- |
| **Target Repository** | `/home/ycwang/work/modelcraft/code/agycraft-mcp` |
| **Release Baseline** | `v0.3.0` (`8d4ef37`) / current verification target `0.3.1` (`aa6af28` + local release prep) |
| **Target Entrypoint** | `/home/ycwang/work/modelcraft/code/agycraft-mcp/dist/index.js` (`382 KB`) |
| **Operating System** | `Linux x86_64` (`7.0.0-44-generic`, Ubuntu) |
| **Node.js Version** | `v22.21.1` |
| **pnpm Version** | `10.27.0` |
| **Unit Test Gate** | **142/142 passed** across 13 test files (`vitest run`) |
| **Typecheck & Build** | `tsc --noEmit` passed; `tsup` build succeeded |
| **Test Timestamp** | `2026-12-06T19:14:00+08:00` – `2026-12-06T19:18:00+08:00` |
| **Isolated Sandbox Mode** | `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-*`, `AGYCRAFT_READONLY=1`, synthetic `transcript.jsonl` brain fixtures |
| **Test Drivers** | CLI subprocess execution (`node dist/index.js ...`) & Node.js Stdio JSON-RPC 2.0 MCP client |
