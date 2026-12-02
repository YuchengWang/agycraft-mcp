# `agycraft-mcp` (`v0.2.1`) Independent End-to-End Evaluation Report

- **Target Under Review**: `/home/ycwang/work/modelcraft/code/agycraft-mcp` (`v0.2.1`)
- **Reference Documents**:
  - [README.md](../../README.md)
  - [CHANGELOG.md](../../CHANGELOG.md)
  - [package.json](../../package.json)
  - [ENVIRONMENT.md](ENVIRONMENT.md)
  - [cli-e2e-cases.md](cli-e2e-cases.md)
  - [mcp-e2e-cases.md](mcp-e2e-cases.md)
- **Evaluation Date**: `2026-12-02`
- **Final Verdict**: **Go — Ready for Release** (All `v0.2.1` functional, privacy, Canonical ID alignment, `unknown` attribution, `doctor --cost` channel isolation, and dual-runtime Node LTS criteria passed; pending only local user review, Git commit, and `npm publish`)

---

## 1. Evaluation Overview

| Evaluation Dimension | Result | Key Findings | Blockers |
| :--- | :---: | :--- | :---: |
| **Canonical Model Registry & `unknown` Zeroing** | PASS | `analyze_token_usage` (`2,979,008,506` global 7d tokens) and `doctor --cost --window 7d` (`2,984,707,544` tokens, `41,335` reqs) under `AGYCRAFT_READONLY=1` with live `MODELCRAFT_DATA_URL` serving `modelcraft-web/public/data/v1/` both reported **`0` `unknown` requests and `0` `unknown` tokens** in `by_model_auth` / `by_model` | None |
| **V2 `ChannelRegistry` & 4-Channel Isolation** | PASS | `ChannelRegistry` loads both `channels` and `auth_channels` (`modelcraft-web/public/data/v1/channels.json`); `diagnose_error` strictly isolates `429 RESOURCE_EXHAUSTED` across `google_oauth`, `gcp_vertex_adc`, `gemini_api_key`, and `vertex_express_key`; `get_saving_recommendations` emits per-channel `channel_reports`; zero-code `mock_enterprise_oidc` extension passed E2E | None |
| **`doctor --cost` Channel Isolation** | PASS | Strictly isolates `Shadow Cost (Shared Quota Pressure)` (`google_oauth`), `Estimated GCP / API Spend` (`gcp_adc`), and `Unattributed Est.` (`unknown`), broken down by Canonical Model x Auth Mode with zero `session_hash`, `project_hash`, or absolute path exposure | None |
| **Anthropic Provider & Deprecation Guide** | PASS | `lookup_model_guide` supports `provider: "anthropic"` (`claude-sonnet-5-5`, `claude-sonnet-4-5`, `claude-opus-4-6`, `claude-haiku-4-5`), filters `gemini-3.8-flash` from `task: "planning"`, and resolves both `gemini-3-8-flash` and `gemini-3.8-flash` with `deprecated` warnings (`-> gemini-4-hydrogen`) | None |
| **Privacy & Sandbox Isolation** | PASS | Zero plaintext home paths, emails, or secret values across all 22 real-project/sandbox CLI & MCP outputs and sandbox `record` persistence (`usage.jsonl` stripped `prompt`, `email`, `api_key`, `file_path`) | None |
| **Dual Node.js LTS Gate** | PASS | `94/94` unit tests across 8 files, `tsc --noEmit`, and `tsup` build (`257.94 KB`) passed on both **Node `v20.20.2`** and **Node `v22.21.1`** | None |
| **Release Verdict (Go / No-Go)** | **Go** | Ready for release | — |

---

## 2. Privacy & `doctor --cost` Isolation Audit

1. **Zero Secret / Path / Hash Leakage**:
   - Real-project `doctor --json`, `doctor --cost --window 7d --json`, `doctor --cost --window 24h`, `preflight --json`, and all 18 MCP tool calls in `MarketSightAI` (`AGYCRAFT_READONLY=1`) produced **0** `/home/ycwang` paths, **0** email addresses, and **0** secret values.
   - `doctor --cost` never emits `session_hash` or `project_hash`.
   - Sandbox `record` (`cli-e2e-cases.md` Case B2) stripped injected `prompt`, `email`, `api_key`, and `file_path` fields and salted-hashed `session_id` and `workspace_dir`.
2. **Strict Auth-Channel Cost Separation**:
   - `google_oauth` (`Shadow Cost (Shared Quota Pressure)`): `~$687.6085` equiv (`7d`), `~$55.5799` equiv (`24h`).
   - `gcp_adc` (`Estimated GCP / API Spend`): `~$7.4221` est. (`7d` & `24h`).
   - `unknown` (`Unattributed Est.`): `~$0.0900` est. (`7d` & `24h`).
   - These three buckets are never summed together in `doctor --cost` or `doctor --json` `cost_summary`.

---

## 3. Canonical ID Alignment & `unknown` Attribution Audit

1. **`analyze_token_usage` (Live Collector Path)**:
   - `global` `7d` (against `modelcraft-web/public/data/v1/`): `2,964,158,644` tokens across `gemini-4-hydrogen` (`21,995` reqs), `gemini-3.8-flash` (`1,037` reqs), `gemini-3.5-flash-lite` (`16,727` reqs), `claude-sonnet-5-5` (`172` reqs), and `gemini-4-neon` (`82` reqs). **`unknown` = `0` requests, `0` tokens.**
   - `auth_mode: "gcp_adc"` (`674` reqs, `104,655,599` tokens) and `auth_mode: "google_oauth"` (`2,864,443,900` tokens in `doctor --cost`) are accurately separated.
2. **Composite Fingerprint Cache & 0-`unknown` `doctor --cost` (`AGYCRAFT_READONLY=1`)**:
   - Even with uncleaned `~/.config/agycraft/` containing `v0.2.0` rollups and legacy `v1` `usage.jsonl` hook records, `doctor --cost --window 7d --json` achieved **`0` `unknown` rows (`0` requests, `0` tokens)** in `by_model_auth` without running `clear-local-data`: stale caches fail the `pkg_version:models_fingerprint:salt_fingerprint` check and are cleanly ignored, while 0-token `v1` hook events are isolated from model attribution.
   - Sandbox verification (`/tmp/agycraft-mcp-v021-sync-test/.agycraft`) confirmed legacy `daily.json` is removed/never written and `watermarks.json` upgrades automatically to `0.2.1:<models_fp>:<salt_fp>` on writable rollup rebuilds.

---

## 4. Dual Node.js LTS Verification Matrix

| Runtime | `pnpm typecheck` | `pnpm test` | `pnpm build` | Notes |
| :--- | :---: | :---: | :---: | :--- |
| **Node `v20.20.2`** (`nvm use 20`, `pnpm 10.27.0`) | PASS (`tsc --noEmit`) | **94/94 passed** (8 test files, `5.22s`) | PASS (`dist/index.js` `257.94 KB`, `17ms`) | Verified Node 20.x LTS compatibility |
| **Node `v22.21.1`** (default runtime, `pnpm 10.27.0`) | PASS (`tsc --noEmit`) | **94/94 passed** (8 test files, `5.14s`) | PASS (`dist/index.js` `257.88 KB`, `16ms`) | Primary runtime & full `modelcraft-web` E2E |

---

## 5. Final Release Evaluation Verdict (Go / No-Go)

**Final Verdict: Go — Ready for Release**

**Pre-Release Checklist**:
1. [x] Verified **94/94** unit tests, `tsc --noEmit`, and `tsup` build on both **Node `v20.20.2`** and **Node `v22.21.1`**.
2. [x] Completed read-only real-project E2E verification on `MarketSightAI` (`AGYCRAFT_READONLY=1`, uncleaned `~/.config/agycraft/`, live `modelcraft-web/public/data/v1/` including `channels.json`), zero-code `mock_enterprise_oidc` channel extension E2E in `/tmp/agycraft-mcp-v2-e2e`, and isolated sandbox E2E verification in `/tmp/agycraft-mcp-v021-e2e` & `/tmp/agycraft-mcp-v021-sync-test`.
3. [x] Synchronized `README.md`, `CHANGELOG.md`, and `verification/v0.2.1/*.md` in 100% English with zero CJK characters.
4. [ ] Local user review of `git status` / `git diff`, followed by Git commit, tag, and `npm publish`.
