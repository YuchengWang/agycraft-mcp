# Contributing to agycraft-mcp

Thank you for your interest in contributing to **agycraft-mcp**!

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

## Architecture & Privacy Red Lines

All contributions must preserve the core privacy and safety guarantees verified by `tests/privacy.test.ts`:

1. **Zero PII & Zero Credential Inspection**: Never read, log, or upload user prompts, model responses, file paths, project names, emails, OAuth tokens, or API keys.
2. **Strict Whitelist (`src/privacy.ts`)**: Any new field persisted to `~/.config/agycraft/usage.jsonl` must be added to `USAGE_RECORD_WHITELIST_KEYS` with strict enum/numeric/salted-hash sanitization.
3. **No Undocumented Internal Endpoints**: Only read local telemetry/logs or fetch public curated snapshots from `YuchengWang/modelcraft-data`.
4. **Backward-Compatible MCP Surface**: Keep existing tool names, parameters, and response fields backward compatible.

## Pull Request Process

1. Fork the repository and create a branch from `main`.
2. Add or update unit tests under `tests/` for any new collector, analyzer, or CLI behavior.
3. Ensure `pnpm typecheck && pnpm test && pnpm build` pass with zero errors.
4. Open a pull request against `main`; automated CI and CodeQL checks will run on your PR.
