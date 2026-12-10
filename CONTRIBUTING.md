# Contributing to agycraft-mcp

Thank you for your interest in contributing to **agycraft-mcp**! Whether you want to submit code, add support for a new AI coding agent, share a token-saving case study, or discuss an idea, we'd love to have you involved.

## Community & GitHub Discussions

We actively use **[GitHub Discussions](https://github.com/YuchengWang/agycraft-mcp/discussions)** as our primary community hub.

### Discussions vs. Issues

| Channel | When to use |
| :--- | :--- |
| **[GitHub Discussions](https://github.com/YuchengWang/agycraft-mcp/discussions)** | Questions, setup troubleshooting, platform adapter proposals, token-audit case studies, and open-ended feedback |
| **[GitHub Issues](https://github.com/YuchengWang/agycraft-mcp/issues)** | Reproducible bugs, regressions, or concrete feature/PR scopes ready for implementation |

### How to Participate in Discussions

- **Q&A & Troubleshooting**: Ask about `doctor`, `mcp-audit`, `hook-guard`, or `analyze_token_usage` behavior. When sharing diagnostics, always sanitize paths and use `--json` / `AGYCRAFT_READONLY=1` output (never paste raw credentials or transcripts).
- **Platform & Adapter Ideas**: Propose collectors, rule scanners, or `PreToolUse` hook adapters for **Cursor (`state.vscdb`), Windsurf, Cline, Roo Code**, or other MCP clients before writing a large PR.
- **Show & Tell**: Share before/after results from `audit_environment` or `analyze_token_usage` (e.g., shrinking resident rules, disabling heavy/duplicate MCPs, or catching runaway polling loops).
- **Error Rules & Model Catalog**: Report new upstream `429`/`403`/`503`/MCP/SSL fault signatures or model routing insights.

## Priority Areas for Code Contributions

1. **New Platform Collectors (`src/collectors/`)**: Read-only parsers for Cursor, Windsurf, Cline, or other coding agents with strict deduplication and subagent attribution.
2. **`PreToolUse` Hook Adapters (`src/cli/hook-guard.ts`)**: Protocol adapters and fail-open guards for additional agent runtimes.
3. **Static MCP & Rules Parsers (`src/analyzers/mcp-audit.ts`, `src/analyzers/rules-hygiene.ts`)**: Support for additional client config formats while keeping zero subprocesses and zero secret reads.
4. **Error Attribution & i18n (`src/analyzers/error-diagnoser.ts`, `src/i18n.ts`)**: New actionable fault rules and English/Chinese parity.

## Project Structure

- `src/server.ts` — Stdio MCP server & Zod tool registrations (`analyze_token_usage`, `get_saving_recommendations`, `diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`, `audit_environment`)
- `src/collectors/` — Read-only local telemetry & transcript parsers (`agy-hook`, `claude-code`, `codex`, `gemini-otel`, `transcript-meta`, `auth-detector`)
- `src/analyzers/` — Pure analysis engines (`token-window`, `antipatterns`, `error-diagnoser`, `mcp-audit`, `rules-hygiene`, `session-lifecycle`)
- `src/cli/` — Offline CLI subcommands (`doctor`, `mcp-audit`, `hook-guard`, `hook-check`, `preflight`, `setup`)
- `src/privacy.ts` — Strict field whitelist and salted-hash / path-redaction guards
- `tests/` — Vitest unit & end-to-end integration suites
- `verification/` — Per-release local E2E evidence (`ENVIRONMENT.md`, `EVALUATION.md`, `cli-e2e-cases.md`, `mcp-e2e-cases.md`)

## Development Setup

Requirements: **Node.js >= 20** and **pnpm 10**.

```bash
git clone https://github.com/YuchengWang/agycraft-mcp.git
cd agycraft-mcp
pnpm install
```

Run checks locally before opening a pull request:

```bash
pnpm typecheck
pnpm test
pnpm build
```

For manual E2E checks against local data, always run in read-only sandbox mode with a temporary config directory:

```bash
AGYCRAFT_READONLY=1 AGYCRAFT_CONFIG_DIR=/tmp/agycraft-dev-test node dist/index.js doctor
```

## Architecture & Privacy Red Lines

All contributions must preserve the core privacy and safety guarantees verified by `tests/privacy.test.ts` and `tests/mcp-audit.test.ts`:

1. **Zero PII & Zero Credential Inspection**: Never read, log, or upload user prompts, model responses, raw file paths, project names, emails, OAuth tokens, or API keys.
2. **Strict Whitelist (`src/privacy.ts`)**: Any new field persisted to `~/.config/agycraft/usage.jsonl` must be added to `USAGE_RECORD_WHITELIST_KEYS` with strict enum/numeric/salted-hash sanitization.
3. **No Undocumented Internal Endpoints**: Only read local telemetry/logs or fetch public curated snapshots from `YuchengWang/modelcraft-data`.
4. **Backward-Compatible MCP Surface & Schema Hygiene**: Keep existing tool names, parameters, and response fields backward compatible, and add `.describe(...)` on every Zod `inputSchema` parameter.

## Pull Request Process

1. For major new collectors or architectural changes, open a thread in **[GitHub Discussions](https://github.com/YuchengWang/agycraft-mcp/discussions)** first to align on the design.
2. Fork the repository and create a branch from `develop`.
3. Add or update unit/integration tests under `tests/` (never commit real host logs or fixtures containing secrets/paths).
4. Ensure `pnpm typecheck && pnpm test && pnpm build` pass with zero errors.
5. Open a pull request against `develop` describing what changed and how it was verified; automated CI and CodeQL checks will run on your PR.

## Release Process

`main` is a protected release branch, while `develop` is the active integration branch:

1. **Develop & Sync on `develop`**: Land all feature work, documentation updates, workflow changes, and automated `sync-snapshots` PRs on `develop` first. Do **not** bump `package.json` `version` until the release scope is ready.
2. **Pre-Release Freeze (`develop`)**:
   - Confirm all intended changes and snapshots are merged into `develop`.
   - Bump `version` in `package.json` and `server.json`, and add the release notes entry in `CHANGELOG.md`.
   - Verify locally with `pnpm typecheck && pnpm test && pnpm build`.
3. **Merge to `main` to Publish**:
   - Open a PR from `develop` into `main` and wait for required status checks (`verify` and `Analyze (javascript-typescript)`) to pass.
   - Merging to `main` triggers `.github/workflows/publish.yml`: if the version in `package.json` is not yet published on npm, it automatically publishes to npm (OIDC provenance), Official MCP Registry, LobeHub Marketplace, and creates the corresponding GitHub Release. (Merges without a version bump safely skip publishing.)
