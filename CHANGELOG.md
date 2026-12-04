# Changelog

All notable changes to `agycraft-mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.4] - 2026-12-04

### Added

- **Consecutive & Sliding-Window `polling_loop` Detection**: Upgraded `collectTranscriptMeta` and `antipatterns` to detect consecutive and sliding-window polling sequences (preventing false negatives in long sessions where polling falls below the 15% overall share threshold).
- **Context-Depth Weighted Waste Quantification**: Quantified `polling_wasted_tokens` and `estimated_wasted_usd` weighted by context depth, triggering `high` severity alerts when polling occurs at `>= 100K` context tokens.
- **Structured Prescriptions & Cross-Client Transcript Discovery**: Enhanced `get_saving_recommendations` with structured `polling_loop` prescriptions and automatic `transcript.jsonl` discovery across both `antigravity` and `antigravity-cli`.

## [0.2.3] - 2026-12-02

### Added

- **Session Lifecycle State Machine & Antipatterns**: Added `session-lifecycle` analyzer and transcript metadata collector to track session states, compaction timing, and lifecycle antipatterns.
- **Hook, Ignore & Telemetry Management CLI**: Added `hook-check`, `hook-manage`, `ignore-manage`, and `telemetry-manage` CLI subcommands with expanded `doctor` hygiene checks.

## [0.2.2] - 2026-12-02

### Added

- **Bilingual Adaptive Output (`lang: "en" | "zh" | "auto"`) & `src/i18n.ts`**: Added bilingual localization support across MCP tool responses and CLI diagnostics, automatically adapting to `en` or `zh` based on explicit `lang` parameter or workspace/environment locale (`auto`), with synchronized bilingual `snapshots/*.json` and **99/99** unit tests passing.

## [0.2.1] - 2026-12-02

### Added

- **Dynamic `ChannelRegistry` (`channels.json`) & 4-Channel Auth Isolation**: Added data-driven `ChannelRegistry` (compatible with both `channels` and `auth_channels` schemas in `channels.json`) enabling zero-code channel extensions, `doctor --auth-mode <channel>` targeted isolation checks, per-channel `channel_reports` in `get_saving_recommendations`, and strict 4-channel `diagnose_error` attribution (`google_oauth`, `gcp_vertex_adc`, `gemini_api_key`, `vertex_express_key`).
- **`doctor --cost` & Readonly Cost Diagnostics**: Added `agycraft-mcp doctor --cost [--window 5h|24h|7d|30d|all] [--json]` and `doctor --json` `cost_summary` / `deprecated_model_in_use` checks with strict `auth_mode` isolation (`Shadow Cost` for `google_oauth` vs `Estimated GCP / API Spend` for `gcp_adc` vs `Unattributed Est.`) and zero `session_hash`, `project_hash`, or absolute path exposure.
- **Canonical Model Registry & `provider: "anthropic"`**: Added Anthropic Claude models (`claude-sonnet-5-5`, `claude-sonnet-4-5`, `claude-opus-4-6`, `claude-haiku-4-5`) to `snapshots/models.json` and `lookup_model_guide`, plus `AGYCRAFT_READONLY=1` zero-write mode.

### Fixed

- **`CHECKPOINT` & `MODEL_TIER_FLASH_LITE` Attribution**: Resolved `unknown` model attribution gaps for AGY `CHECKPOINT` transcript events and background `MODEL_TIER_FLASH_LITE` CLI logs (`gemini-3.5-flash-lite`), achieving `0` `unknown` in live `analyze_token_usage` and `cli-log` attribution.
- **Deprecation Filtering & Alias Resolution**: Filtered deprecated `gemini-3.8-flash` from `lookup_model_guide({ task: "planning" })` while resolving both `gemini-3-8-flash` and `gemini-3.8-flash` with `deprecation_warnings` pointing to `gemini-4-hydrogen`.

## [0.2.0] - 2026-12-02

### Added

- **`preflight` Cloud Guard & Node 20+ Support**: Added `agycraft-mcp preflight [--json]` and relaxed `engines.node` to `>=20.0.0`.
- **Incremental `rollups/` (`v2`), Project Scope & Mixed-Auth Isolation**: Added `scope: "global" | "project"` with salted `project_hash`, `auth_context` / `auth_mode` isolation, and shadow cost estimation.
- **Single-Call `behavior_summary` & `executive_summary`**: Upgraded `get_saving_recommendations` with gentle phase-milestone compaction advice (`>=85%` KV cache hit rate) and Python/data `.geminiignore` exclusions.
- **4 GCP / Vertex AI `diagnose_error` Rules**: Added `gcp-vertex-api-disabled`, `gcp-adc-expired`, `gcp-vertex-iam-or-location`, and `gcp-vpc-sc-blocked` with BigQuery/GCS anti-false-positive protection.

## [0.1.0] - 2026-11-26

### Added

- **5 MCP Tools** via Stdio MCP server:
  - `analyze_token_usage`: Inspect 5h / 24h / 7d shared-bucket consumption, Thinking output cost share, and `<4,096` implicit KV cache misses, with `hook_events_without_tokens` mode when hook events record turns without token counts.
  - `get_saving_recommendations`: Detect long-session snowballs, heavy model mismatches, Thinking downgrade opportunities, and autonomous agent failure loops, including a `long_session_snowball` false-positive fix.
  - `diagnose_error`: 8-domain `error-diagnoser` with priority scoring covering Quota/429 desync, Auth/403 mismatch, Capacity/503-504, MCP transport, Network/SSL, Structured Output, Function Calling, and Context/Token limits.
  - `lookup_model_guide`: Model selection, Orchestrator pairings, and deprecation warnings backed by versioned snapshots.
  - `get_ecosystem_status`: Upstream status summary, PT midnight reset countdown, and rolling 5h/7d reset countdowns with explicit `is_local_estimate` disclaimer.
- **CLI Subcommands**:
  - `doctor [--json]`: Offline preflight and context hygiene checks for Antigravity (`mcp_config.json`) and Gemini CLI (`settings.json`).
  - `setup`: Non-destructive opt-in AGY Hook and Gemini CLI OTel (`logPrompts: false`) configuration snippets.
  - `record`: Append strictly whitelisted numeric hook payloads from stdin to `~/.config/agycraft/usage.jsonl`.
  - `clear-local-data`: Delete local usage logs and cached snapshots.
- **Privacy-First Architecture**:
  - Strict numeric/metadata whitelist (`v`, `ts`, `provider`, `product`, `session_hash`, `model`, `input_tokens`, `output_tokens`, `context_used_pct`, `tool_calls`, `turn_index`, `error_code`) — prompts, responses, source code, file paths, project names, and emails are never written or logged.
  - Zero native dependencies (pure TypeScript/JavaScript for Node 22+) and bundled offline fallback snapshots in `snapshots/`.
