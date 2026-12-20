# agycraft-mcp Project Rules

## Scope
- Target runtime is **Antigravity (`agy`)** only. Do not expand or claim support for untested runtimes.

## Verification & Release SOP
1. Before committing or releasing, run `pnpm typecheck && pnpm test && pnpm build`.
2. Daily development commits go to `develop`.
3. To release a new version:
   - Bump `package.json`, update `CHANGELOG.md`, and add `verification/vX.Y.Z/EVALUATION.md` on `develop`.
   - Open a PR from `develop` → `main` and merge it.
   - **Do NOT manually run `gh release create`** after merging to `main` — `.github/workflows/publish.yml` automatically publishes to npm (OIDC), Official MCP Registry, LobeHub Marketplace, and creates the GitHub Release.
4. For automated `chore/sync-snapshots` PRs created by `github-actions[bot]`: if `CI` stops with `action_required`, run `gh run rerun <run_id>` to approve and re-trigger checks before merging.
