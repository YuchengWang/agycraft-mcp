# Verification Environment (`v0.4.1`)

- **Bundle**: `dist/index.js` (`503.98 KB` ESM), TypeScript (`tsc --noEmit`), `vitest v5.1.2`
- **OS & Runtime**: Linux (`x86_64`), Node.js `>=20`, `pnpm`
- **Isolation Mode**:
  - `AGYCRAFT_READONLY=1`
  - Unit & integration suites use isolated temporary directories (`mkdtemp`) cleaned in `finally` blocks
- **Host Configs Audited (Read-Only)**:
  - **Antigravity (AGY)**: `~/.gemini/` + `/home/ycwang/work/marketsightai/code/MarketSightAI`
  - **Codex CLI**: `~/.codex/config.toml`
  - **Cursor**: `~/.cursor/mcp.json`
  - **Claude Code**: `~/.claude.json`
