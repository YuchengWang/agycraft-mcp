# Verification Environment (`v0.3.2`)

- **Package**: `agycraft-mcp@0.3.2` (`dist/index.js`, `422.59 KB` ESM bundle)
- **OS**: Linux (`x86_64`)
- **Runtime**: Node.js `>=20`, `pnpm`, `vitest v5.1.2`, `tsup v9.0.0`, `tsc --noEmit`
- **Isolation Mode**:
  - `AGYCRAFT_READONLY=1`
  - `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-v032` (deleted after test completion: `CLEANUP_OK`)
- **Target Workspaces Tested**:
  - `agycraft-mcp` unit & MCP suite: `/home/ycwang/work/modelcraft/code/agycraft-mcp`
  - Real-world rules & skills bloat E2E: `/home/ycwang/work/marketsightai/code/MarketSightAI` (read-only `doctor --json --lang zh`)
  - Real-world `brain/` transcript O(1) tail latency E2E: `5,247,743` bytes (`transcript.jsonl`) and `6,870,324` bytes (`transcript_full.jsonl`)
