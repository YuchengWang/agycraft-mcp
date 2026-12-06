# CLI E2E Verification Cases (`v0.4.1`)

## Case 1: Real-Host `mcp-audit` with Source Attribution & Cross-Platform Deduplication
- **Command**:
  ```bash
  node dist/index.js mcp-audit --cwd /home/ycwang/work/marketsightai/code/MarketSightAI
  ```
- **Observed Outcome (`PASS`)**:
  - Exit code `0`.
  - Combined summary: `9/10 active | 160 tools | per-turn ~653 tok | full schema ~67,622 tok | lazy savings ~66,969 tok (99%)`.
  - Every server row includes its config source path (e.g. `(~/.gemini/config/mcp_config.json)`, `(./.agent/plugins/marketsightai-cli/mcp_config.json)`, `(~/.codex/config.toml)`).
  - `cua` configured in both AGY and Cursor is deduplicated in `Diagnostics & Recommendations`: `Heavy MCP schema(s) detected (2 server(s) >= 10,000 tok)` (`cua`, `chrome_devtools`).
  - Prior to removing a missing `cua-driver` binary in `~/.claude.json`, `[DEAD ENTRYPOINT]` flagged `~/.cua-driver/packages/releases/0.55.0-x86_64-unknown-linux-gnu/cua-driver`; re-running after cleanup confirmed `0` dead entrypoints.
