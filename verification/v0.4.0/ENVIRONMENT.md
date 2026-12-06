# Verification Environment (`v0.4.0` Multi-Platform)

- **Bundle**: `dist/index.js` (`494.09 KB` ESM), TypeScript (`tsc --noEmit`), `vitest v5.1.2`
- **OS & Runtime**: Linux (`x86_64`), Node.js `>=20`, `pnpm`
- **Isolation Mode**:
  - `AGYCRAFT_READONLY=1`
  - `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-multi` (deleted after verification: `CLEANUP_OK`)
  - `AGYCRAFT_CLAUDE_DIR=~/.claude/projects`, `AGYCRAFT_CODEX_DIR=~/.codex/sessions` (explicit opt-in for real-host read-only replay)
- **Host Stock Data Audited**:
  - **Claude Code**: `~/.claude/projects/` (`9` files, `2.0 MB`), `~/.claude.json`
  - **Codex CLI**: `~/.codex/sessions/` (`31` files, `121 MB`), `~/.codex/config.toml`
  - **Cursor**: `~/.cursor/mcp.json`
  - **Antigravity (AGY)**: `~/.gemini/` + `/home/ycwang/work/marketsightai/code/MarketSightAI`
