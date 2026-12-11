# Privacy Policy

**agycraft-mcp** is a privacy-first, local-only diagnostic MCP server and CLI tool. We do **not** collect, transmit, store, sell, or share any personal data, prompts, model responses, source code, or credentials.

## 1. Local Data Inspected (Read-Only)

All token analysis, rollup aggregation, transcript scanning, and environment audits run **100% locally** on your machine. Depending on the tool or CLI subcommand invoked, `agycraft-mcp` may read:

- **Local Telemetry & Cache (`~/.config/agycraft/` or `$AGYCRAFT_CONFIG_DIR`)**:
  - `usage.jsonl` (sanitized numeric/enum metadata only)
  - `.salt` (random local salt used for one-way SHA-256 hashing of `session_hash` and `project_hash`)
  - `cache/` (cached public JSON snapshots and daily `traces/YYYY-MM-DD.jsonl` numeric/event logs)
  - `rollups/` (locally aggregated numeric time-series rollups)
- **Antigravity (AGY) Local Logs (`~/.gemini/antigravity-cli/`)**:
  - `brain/` (structural transcript metadata: step counts, token counts, tool names, and error status — prompts and responses are never logged or exported)
  - `history.jsonl` and `log/` (session/channel attribution metadata)
- **Gemini CLI, Claude Code, Codex CLI & Cursor Configs/Logs**:
  - `~/.gemini/telemetry_stats.jsonl` and `~/.gemini/settings.json`
  - `~/.claude/projects/**/*.jsonl` and `~/.claude.json`
  - `~/.codex/sessions/**/*.jsonl` and `~/.codex/config.toml`
  - `~/.cursor/mcp.json`
- **Workspace Configs & Hygiene Files (in the target `cwd` / `workspace_dir`)**:
  - `.mcp.json`, `.cursor/mcp.json`, `.agent/`, `.claude/`, `.codex/skills/`, `.cursor/rules/`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules`, and `.geminiignore` (existence check only).

### Credential & Path Protections

- **Zero Credential Inspection**: Credential files (`oauth_creds.json`, `application_default_credentials.json`) are checked via `fs.existsSync` only — they are never read, parsed, or logged.
- **Strict Metadata Whitelist (`src/privacy.ts`)**: `usage.jsonl` and `rollups/` only persist whitelisted numeric/enum fields and salted SHA-256 hashes (`session_hash`, `project_hash`). Prompts, responses, source code, emails, and raw absolute paths are never written or returned.
- **No Child Processes in Static Audits**: `audit_environment` and `mcp-audit` inspect configuration files statically without spawning external MCP servers or shell commands.

## 2. External Network Endpoints

`agycraft-mcp` never uploads user telemetry or workspace data. Network access is strictly limited to:

- **Public Read-Only JSON Snapshots (`src/remote/snapshot-client.ts`)**:
  - Used by the 5 snapshot-backed MCP tools (`analyze_token_usage`, `get_saving_recommendations`, `diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`) and `doctor` / `preflight` / `wrapped` CLI commands.
  - Performs **parameterless HTTP `GET` requests** (with `If-None-Match` / ETag caching) to public static JSON snapshots from `YuchengWang/modelcraft-data`:
    - `https://cdn.jsdelivr.net/gh/YuchengWang/modelcraft-data@main/data/v1`
    - `https://yuchengwang.github.io/modelcraft-data/data/v1`
    - `https://raw.githubusercontent.com/YuchengWang/modelcraft-data/main/data/v1`
    - (Configurable via `AGYCRAFT_DATA_URL`; bundled offline fallbacks exist in `snapshots/`).
  - `audit_environment` makes **zero** network requests (`openWorldHint: false`).
- **Explicit CLI Version Check (`agycraft-mcp upgrade`)**:
  - Only when explicitly invoked via the `upgrade` CLI subcommand, queries the public npm registry (`https://registry.npmjs.org/agycraft-mcp/latest`) to check for newer releases.

## 3. Data Retention & Deletion

- You can delete all locally persisted `agycraft-mcp` state (`usage.jsonl`, `.salt`, `cache/`, `rollups/`) at any time by running:
  ```bash
  npx -y agycraft-mcp clear-local-data
  ```
- Set `AGYCRAFT_READONLY=1` to run in zero-write mode.

## 4. Contact & Security Reporting

For privacy questions or to report a privacy boundary issue, please open a private report via [GitHub Security Advisories](https://github.com/YuchengWang/agycraft-mcp/security/advisories/new) or see [SECURITY.md](SECURITY.md).
