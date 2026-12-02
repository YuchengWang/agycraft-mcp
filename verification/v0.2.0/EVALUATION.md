# `agycraft-mcp` (`v0.2.0`) Independent End-to-End Evaluation Report

- **Target Under Review**: `/home/ycwang/work/modelcraft/code/agycraft-mcp` (`v0.2.0`)
- **Reference Documents**:
  - [README.md](../../README.md)
  - [package.json](../../package.json)
  - [ENVIRONMENT.md](ENVIRONMENT.md)
  - [mcp-e2e-cases.md](mcp-e2e-cases.md)
  - [cli-e2e-cases.md](cli-e2e-cases.md)
- **Evaluation Date**: `2026-12-02`
- **Final Verdict**: **Go — Ready for Release** (Meets all `v0.2.0` functional, privacy, concurrency, and dual-runtime Node LTS release criteria; pending only local user review, Git commit, and `npm publish`)

---

## 1. Evaluation Overview

| Evaluation Dimension | Result | Key Findings | Blockers |
| :--- | :---: | :--- | :---: |
| **MCP Design Intent Compliance** | PASS | Zero secret leakage, protocol resilience, snowball & loop detection, gentle compaction under `>=85%` KV cache hit rate, 4 granular GCP/Vertex AI rules with BigQuery/GCS anti-false-positive, `rollups/` `v2` incremental aggregation, `scope: "project"` isolation, `auth_context` mixed-auth isolation, and `preflight` exit codes all conform to design contracts | None |
| **Evidence Completeness & Reproducibility** | PASS | All 10 MCP E2E cases and 6 CLI E2E categories (19 sub-cases) include executable commands, payloads, raw outputs, exit codes, and millisecond timings; dual-runtime Node `v22.21.1` & `v20.20.2` (`65/65` unit tests) records complete | None |
| **Privacy & Concurrency Safety Audit** | PASS | Salted one-way `project_hash` & `session_hash`, `0600` file permissions, `existsSync`-only credential checks, atomic JSON writes, stale lock recovery (`10s`), and `watermarks.json` `salt_fingerprint` invalidation verified | None |
| **Release Verdict (Go / No-Go)** | **Go** | Core features, sandbox isolation, privacy/concurrency safety, unit test gate (`65/65` across 7 files), and dual Node `v20.20.2` / `v22.21.1` verification all passed | — |

---

## 2. Privacy & Concurrency Safety Audit

1. **Environment Variable & Secret Protection**:
   - `cli-e2e-cases.md` (Case 1C-1, Case 1C-2) injected `DUMMY_TEST_API_KEY` and `GEMINI_API_KEY` into `doctor --json`; output reported only the count of `*TOKEN*/*KEY*/*SECRET*` variables and boolean presence (`GEMINI_API_KEY/GOOGLE_API_KEY set: true`), with zero plaintext secret leakage.
   - `mcp-e2e-cases.md` (Case 3) stripped `/(TOKEN|KEY|SECRET)/i` env vars and injected fake tokens, prompts, and file paths into `diagnose_error` and `get_saving_recommendations`; tool responses returned only structured diagnosis IDs and numeric counts (`diagContainsSecret = false`, `recContainsSecret = false`).
   - `src/collectors/auth-detector.ts`: `detectAuthContext()` checks `~/.gemini/oauth_creds.json` and `~/.config/gcloud/application_default_credentials.json` strictly via `existsSync` — credential file contents and secret env var values are never read, parsed, or logged.
2. **Whitelisted Disk Writes & Salted One-Way Hashing**:
   - `cli-e2e-cases.md` (Case 4A & Case 6): `record` strips sensitive fields (`prompt`, `email`, `file_path`, `api_key`, `code`) and hashes `session_id` into `session_hash` and `workspace_dir`/`cwd` into `project_hash` (`55ea5efebc58`, `ffd2057e564b`) using the local `.salt` (`0600`). Raw workspace paths are never persisted or returned.
3. **Incremental Rollups Concurrency & Salt Invalidation**:
   - `src/storage/rollups.ts` (`v2` schema) uses atomic temp-file writes + rename (`atomicWriteJson`), exclusive lockfile acquisition (`wx` flag with `10_000 ms` stale lock recovery), and `watermarks.json` (`v: 2`) storing `salt_fingerprint` so salt rotation or `clear-local-data` cleanly invalidates and rebuilds rollups without mixing stale hashes.
   - `clear-local-data` (Case 4B & Case 6) cleanly removes `usage.jsonl`, `.salt`, `cache/`, and `rollups/` (`4 path(s) processed`) inside `AGYCRAFT_CONFIG_DIR` without touching `~/.config/agycraft`.

---

## 3. Dual Node.js LTS Verification Matrix

| Runtime | `pnpm typecheck` | `pnpm test` | `pnpm build` | Notes |
| :--- | :---: | :---: | :---: | :--- |
| **Node `v20.20.2`** (`nvm use 20`, `pnpm 10.27.0`) | PASS (`tsc --noEmit`) | **65/65 passed** (7 test files, `2.10s`) | PASS (`dist/index.js` `182.10 KB`, `14ms`; `dist/index.d.ts` `769ms`) | Verified `engines.node >= 20.0.0` compatibility & `doctor --json` Node 20.x `ok` status |
| **Node `v22.21.1`** (default runtime, `pnpm 10.27.0`) | PASS (`tsc --noEmit`) | **65/65 passed** (7 test files, `1.93s`) | PASS (`dist/index.js` `182.10 KB`, `13ms`; `dist/index.d.ts` `738ms`) | Primary runtime & full `/tmp/agycraft-mcp-v02-final-doc-check` E2E smoke suite |

Test breakdown (`65/65` across 7 files):
- `tests/remote.test.ts` (3 tests)
- `tests/cli.test.ts` (6 tests)
- `tests/collectors.test.ts` (10 tests)
- `tests/privacy.test.ts` (11 tests)
- `tests/analyzers.test.ts` (20 tests)
- `tests/rollups.test.ts` (6 tests)
- `tests/server.test.ts` (9 tests)

---

## 4. Core Functional & Interference Verification Summary

| Core Capability | Test Case | Observed Result | Compliance |
| :--- | :--- | :--- | :---: |
| **MCP Protocol Resilience** | MCP Case 1–2 | `initialize` (`61.49–64.55 ms`), `tools/list` (`2.38–2.63 ms`) for all 5 tools; server survived 6 classes of malformed JSON / unknown method / invalid schema inputs (`serverExited: false`) | Pass |
| **Snowball & Failure Loop Detection** | MCP Case 4 | `analyze_token_usage` (`4.68 ms`) & `get_saving_recommendations` (`1.06 ms`) accurately triggered `long_session_snowball` and `infinite_loop_warning` (`healthy: false`) | Pass |
| **Incremental `rollups/` (`v2`), Project Scope & Shadow Cost** | MCP Case 7 | `summary` (`3.07 ms`), `daily` (`3.57 ms`, `source: "rollups"`), `hourly` (`7.97 ms`); `scope: "project"` isolated `project_hash: "55ea5efebc58"` with `unattributed_sessions_excluded: 1`; `rollups/` contained `daily.json` (`v: 2`), `weekly.json`, `monthly.json`, `hourly/`, `watermarks.json` (`v: 2`, `salt_fingerprint` present) | Pass |
| **Single-Call `behavior_summary` & `executive_summary`** | MCP Case 8 | `get_saving_recommendations` (`3.33 ms`) returned `behavior_summary` (`avg_input_tokens_per_request: 110000`, `cache_hit_rate_pct: 90`, `estimated_cache_savings_usd: 0.4653`, `project_share_of_global_pct: 97.3`, `top_models`, `peak_hours`, `auth_context`) and `executive_summary`; `90%` KV cache hit rate triggered gentle phase-milestone compaction advice (`15–30%`) instead of mechanical `/compact` | Pass |
| **4 GCP / Vertex AI Rules & BigQuery Anti-False-Positive** | MCP Case 5 & Case 9 | `gcp-vertex-api-disabled` (`1.22 ms`), `gcp-adc-expired` (`0.93 ms`), `gcp-vertex-iam-or-location` (`0.80 ms`), `gcp-vpc-sc-blocked` (`0.63 ms`) all matched accurately; BigQuery `400 INVALID_ARGUMENT` (`0.89 ms`) and `403 Access Denied: BigQuery` (`0.73 ms`) returned `unclassified` | Pass |
| **Mixed-Auth `auth_context` & Offline Fallback** | MCP Case 6 & Case 10 | `get_ecosystem_status` (`1.50 ms`) accurately reported `detected_modes: ["google_oauth", "gcp_adc", "api_key"]`, `has_mixed_auth: true`, and `bundled_fallback` | Pass |
| **`preflight` Status & Exit Code Contract** | CLI Case 3 & Case 6 | Local mock verification confirmed `operational` (`exit 0`, `77.49 ms`) and `degraded` / `active_incidents` / `429` / `503` / HTTP `403` / HTTP `500` / `ECONNREFUSED` (`exit 1`, `73–78 ms`) | Pass |

---

## 5. Final Release Evaluation Verdict (Go / No-Go)

**Final Verdict: Go — Ready for Release**

`agycraft-mcp` (`v0.2.0`) has passed comprehensive end-to-end verification across privacy & concurrency safety, incremental `rollups/` (`v2`), project-scoped & mixed-auth isolation, single-call `behavior_summary` & `executive_summary`, 4 granular GCP / Vertex AI diagnosis rules with BigQuery/GCS anti-false-positive protection, and the `preflight` status gate, and has been verified on both **Node `v20.20.2`** and **Node `v22.21.1`** with **65/65 unit tests passing**.

**Pre-Release Checklist**:
1. [x] Verified **65/65** unit tests, `tsc --noEmit`, and `tsup` build on both **Node `v20.20.2`** and **Node `v22.21.1`**.
2. [x] Completed final sandbox E2E smoke verification in `/tmp/agycraft-mcp-v02-final-doc-check` covering all `v0.2.0` CLI and MCP capabilities.
3. [x] Synchronized `README.md` and `verification/v0.2.0/*.md` in 100% English with zero CJK characters.
4. [ ] Local user review of `git status` / `git diff`, followed by Git commit, tag, and `npm publish`.
