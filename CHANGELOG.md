# Changelog

All notable changes to `agycraft-mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.9] - 2026-12-22

### Added

- **Tool Efficiency & Duplicate-Read Audit (`src/analyzers/tool-efficiency.ts`, `src/analyzers/antipatterns.ts`, `tests/tool-efficiency.test.ts`)**: Added `analyzeToolEfficiency` and `buildToolEfficiencyRecommendations` (with optional `toolEvents` integration on `analyzeAntipatterns`, keeping existing behavior 100% unchanged when omitted) to audit:
  - **Interval-containment duplicate reads** (`interval_duplicate_read`) within a 60m window and consecutive full reads, with hashed path redaction (`redactFilePath`) and token waste estimates.
  - **Serial fragment calls** (`serial_fragment_calls`) tracking unbatched `run_command` / `read_file` streaks.
  - **Noisy command bloat** (`noisy_command_bloat`) flagging high-output commands missing compact flags (`--stat`, `--quiet`, `--short`, `head`, `tail`, `compact`).
  - **MCP status polling storms** (`mcp_polling_storm`) scoped to status/lifecycle polling tools (`manage_task`, `manage_subagents`, `poll_*`, `*_status`, and explicit status `list_*` allowlist) with argument-aware deduplication to avoid false positives on directory/resource listing.
  - **Subagent model routing mismatch** (`subagent_model_routing_mismatch`) auditing lightweight/mechanical tasks routed to `inherit` or heavy models.
- **Rule Section Duplicate & Lazy-Load Audit (`src/analyzers/rules-section-audit.ts`, `src/analyzers/rules-hygiene.ts`, `tests/rules-section-audit.test.ts`)**: Added `analyzeRuleSections` and `buildSectionAuditChecks` to detect cross-file duplicate Markdown sections/paragraphs (`rule_section_duplicate`, e.g. repeated `Quick Schemas` blocks), identify heavy resident blocks suited for lazy-loaded skills/references (`rule_lazy_load_candidate`: large fenced code blocks, large tables, long troubleshooting/reference sections), estimate deduplicated resident token savings (`estimated_resident_savings_tokens`), and redact paths/keys/emails from snippets and headings.
- **Anomaly Rollup Summary & Optional `agy-fast` Bridge Check (`src/analyzers/anomaly-summary.ts`, `src/cli/doctor.ts`, `src/cli/trace-summary.ts`, `tests/anomaly-summary.test.ts`)**: Added read-only `collectAnomalySummary` and `formatAnomalySummaryLines` to summarize active/expired `*.anomaly.json` markers (`ttft_spike`, `cache_collapse`, `rate_limit_429`) without exposing session filenames or absolute paths, and optionally verify local `agy-fast` plugin bridge readiness (zero coupling, silent when not installed). Also added `anomalyStateDir`, `homeDir`, and `env` overrides to `TraceSummaryOptions`.
- **GitHub Release Tarball & Checksums (`.github/workflows/publish.yml`)**: Attached `npm pack` `.tgz` tarball and `SHA256SUMS.txt` (staged under `${RUNNER_TEMP}/release-assets`) when creating future GitHub Releases.

### Fixed

- **Test Environment Isolation (`tests/trace-and-bloat.test.ts`)**: Isolated `AGYCRAFT_CONFIG_DIR` and `AGY_FAST_STATE_DIR` to a temp directory during the `trace-summary` CLI integration test so local test runs do not scan the host's live `usage.jsonl`.
- **Review Hardening & `agy-fast`-Optional Neutrality (`src/analyzers/antipatterns.ts`, `src/analyzers/tool-efficiency.ts`, `src/analyzers/rules-section-audit.ts`, `src/analyzers/anomaly-summary.ts`, `src/cli/trace-summary.ts`)**: Prevented `channel_reports` from inheriting global `toolEvents`, enforced `Number.isFinite` on numeric timestamp/turn checks, tightened `~user/` and `C:/...` path redaction (including section headings), ensured `detectHooksSignal` checks `hooks/hooks.json` when root `hooks.json` has no matching signal, made `serial_fragment_calls` recommendations tool-neutral (no `agy-fast` assumption), and hid `agy-fast` counts in the `trace-summary` Daily Receipt when `agy_fast_blocks === 0`.

## [0.4.8] - 2026-12-20

### Changed

- **Snapshot Sync Observability (`.github/workflows/sync-snapshots.yml`)**: Added a `Print model availability diff summary` step before running verification tests so upstream `availability.products` removals or additions (e.g. `agy` tag changes) are immediately visible in Actions logs.
- **Publish Workflow Serialization & Release SOP (`.github/workflows/publish.yml`, `AGENTS.md`)**: Serialized `publish.yml` via `concurrency.group: publish-release` (`cancel-in-progress: false`) and documented the `develop -> main` release and `sync-snapshots` PR approval SOP in `AGENTS.md`.

### Fixed

- **Snapshot Status Assertion (`tests/server.test.ts`)**: Relaxed the bundled snapshot test to accept valid non-operational `overall_status` values (PR #28).

## [0.4.7] - 2026-12-14

### Added

- **High-Watermark Read & Image Guards (`src/cli/hook-guard.ts`, `tests/hook-guard.test.ts`)**: Added `checkHighWatermarkReadGuard` for interactive `>=150K` sessions to block direct image/PDF `read_file` calls (`IMAGE_IN_MAIN_SESSION_GUARD`) and unbounded `read_file` calls without line ranges (`UNBOUNDED_READ_GUARD`).
- **Live KV Cache Warmth Tag & Handoff Check (`src/analyzers/session-lifecycle.ts`, `src/cli/hook-check.ts`)**: Added `formatLifecycleTelemetryTag` (`[ctx | cache WARM/COOLING/COLD | idle | turns]`) to lifecycle notices and `hasRecentHandoffFile` to verify `tmp/handoff*.md` before `SUGGEST_NEW_SESSION` / `URGENT_ROTATE`.
- **`/compact` ROI Metrics (`src/cli/trace-summary.ts`, `tests/trace-and-bloat.test.ts`)**: Added `compaction_events`, `compaction_saved_tokens`, `compaction_avg_drop_pct`, `compaction_post_cache_hit_pct`, and `compaction_re_bloat_count` to `summarizeDay` and `formatTraceSummaryReport`.
- **Zombie MCP Utilization Audit (`src/analyzers/mcp-audit.ts`, `src/cli/mcp-audit.ts`, `tests/mcp-audit.test.ts`)**: Correlated 7-day `hook_guard` trace tool usage with static MCP schemas to flag `0 calls/7d` heavy/enabled servers (`mcp_zombie_server`).
- **GitHub Star Hint & User Guide (`src/cli/doctor.ts`, `USER_GUIDE.md`)**: Added a lightweight GitHub Star footer to `doctor` / `doctor --cost` and extracted prompt recipes, guardrails, and CLI/MCP reference tables into `USER_GUIDE.md`.

### Changed

- **Focused Scope on Antigravity (`agy`) (`README.md`)**: Narrowed `README.md` to a minimal 3-step `Quick Start` and `agy`-only scope statement (removing cross-platform capability tables and noting that other environments have not been strictly tested).

## [0.4.6] - 2026-12-12

### Added

- **MCP Tool `annotations` (`src/server.ts`, `tests/server.test.ts`)**: Added standard MCP behavioral annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) to all 6 registered tools (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` across all 6; `openWorldHint: true` for the 5 snapshot-backed tools and `openWorldHint: false` for the 100% local `audit_environment` tool).
- **Explicit Tool Error Handling (`src/server.ts`, `tests/server.test.ts`)**: Added `toToolErrorResult` and `try / catch` blocks across all 6 MCP tool handlers to return structured `isError: true` JSON payloads on unexpected failures.
- **Privacy Policy & Ecosystem Manifests (`PRIVACY.md`, `smithery.yaml`, `.antigravity-plugin/plugin.json`, `mcp_config.json`, `assets/logo.svg`, `README.md`)**: Added root `PRIVACY.md`, Smithery and Antigravity plugin manifests with logo assets, and updated `README.md` with verified MCP directory links and score badges.

### Changed

- **Unified `server.registerTool` Registration (`src/server.ts`)**: Migrated the first 5 MCP tools from deprecated `server.tool(...)` overloads to `server.registerTool(...)` for consistency with `audit_environment`.
- **Bundled Snapshot Catalog Revision 10 (`snapshots/models.json`, `snapshots/status.json`, `snapshots/updates.json`)**: Synced bundled offline fallback snapshots to `catalog_revision: 10` (**124** models) via PR #23.
- **Snapshot-Decoupled Tests (`tests/analyzers.test.ts`, `tests/server.test.ts`)**: Decoupled flash codename and model guide assertions from live snapshot changes (183/183 tests passing).

## [0.4.5] - 2026-12-11

### Changed

- **Bundled Multi-Platform Model Catalog (`snapshots/models.json`)**: Synced bundled offline fallback snapshots to `catalog_revision: 3` (**78** models across `google` 17, `anthropic` 20, and `openai` 41), incorporating newly discovered OpenAI/Codex and Anthropic models with LiteLLM community pricing references and updated `fallback_pricing` rules.
- **Snapshot Sync & Release Workflow (`.github/workflows/sync-snapshots.yml`, `CONTRIBUTING.md`)**: Targeted automated daily `sync-snapshots` PRs at `develop` instead of `main`, and documented the `develop -> main` release process in `CONTRIBUTING.md`.

## [0.4.4] - 2026-12-11

### Added

- **`upgrade` CLI Subcommand (`src/cli/upgrade.ts`, `src/index.ts`, `tests/upgrade.test.ts`)**: Added `agycraft-mcp upgrade [--dry-run] [--lang en|zh|auto] [--json]` to check the npm registry (with `status.json` snapshot fallback) and upgrade global `agycraft-mcp@latest` installations.
- **Update Notice in `wrapped` Card (`src/cli/wrapped.ts`, `src/cli/doctor.ts`)**: Surfaced `update_available` in `runWrapped` / `formatWrappedReport` when `status.json` reports a newer `agycraft-mcp` release, and exported `loadCachedOrBundledStatusSnapshot`.
- **Security & Privacy Policy (`SECURITY.md`)**: Added root `SECURITY.md` documenting supported versions, local-only privacy guarantees, and private vulnerability reporting via GitHub Security Advisories.

### Changed

- **Setup & Release Automation (`setup.md`, `.github/workflows/publish.yml`)**: Documented `agycraft-mcp upgrade --dry-run` and `npx --prefer-online` auto-update usage in `setup.md`; updated `publish.yml` to automatically publish to npm, Official MCP Registry, LobeHub Marketplace, and GitHub Releases on `main` merges when `package.json` introduces an unpublished version.
- **Test Coverage**: Expanded test suite to **20/20** test files and **181/181** passing tests (`tests/upgrade.test.ts`).

## [0.4.3] - 2026-12-09

### Added

- **`wrapped` CLI Subcommand (`src/cli/wrapped.ts`, `src/index.ts`)**: Added `agycraft-mcp wrapped [--window 5h|24h|7d] [--lang en|zh|auto] [--json]` to print a 100% local, privacy-safe shareable stats card summarizing total tokens, KV cache savings, guardrail blocks, `/compact` drops, and top model.
- **Shareable Receipt Cards (`src/cli/trace-summary.ts`, `src/cli/mcp-audit.ts`)**: Appended compact `Daily Receipt` and `MCP Diet Receipt` snapshot cards to `trace-summary` and `mcp-audit` outputs.
- **Instant `/compact` Adoption Feedback (`src/cli/hook-check.ts`, `src/analyzers/session-lifecycle.ts`)**: Added `formatCompactAdoptedCelebration` to surface token/bandwidth drop wins when `compact_adopted` drops `>= 20K` tokens.
- **MCP `headline` & `localization_hint` (`src/server.ts`)**: Added a concise `headline` summary and `localization_hint` to `analyze_token_usage` output so host agents present metrics in the user's active conversation language.

### Changed

- **Host-Compatible `hook-check` JSON Output (`src/cli/hook-check.ts`, `src/index.ts`)**: Replaced silent `stderr` output with host-standard JSON (`injectSteps` + `decision: "continue"` for Antigravity protojson, `decision: "block"` + `systemMessage` for Claude Code, `{}` when suppressed/loop-guarded) plus `--format auto|agy|claude-code` and a universal conversation-language directive.
- **Bandwidth Impact in Lifecycle Advice (`src/analyzers/session-lifecycle.ts`)**: Included estimated per-request HTTP upload payload (`~KB/req`) in `SUGGEST_COMPACT`, `SUGGEST_NEW_SESSION`, and `URGENT_ROTATE` notices.
- **Test Coverage**: Expanded test suite to **19/19** test files and **179/179** passing tests (`tests/wrapped.test.ts`).

### Fixed

- **Upstream `channels.json` Snapshot Compatibility (`src/collectors/channel-registry.ts`, `tests/channels-v2.test.ts`, `tests/privacy.test.ts`, `tests/collectors.test.ts`)**: Added `legacy_id` (`gcp_vertex_adc` → `gcp_adc`, `gemini_api_key` → `api_key`), `gcp` settings key, and `consumer`/`gcp` log-method fallbacks in `ChannelRegistry`, and updated tests to support both `channels` and `auth_channels` schemas from `modelcraft-data`.

## [0.4.2] - 2026-12-08

### Added

- **`trace-summary` CLI Subcommand (`src/cli/trace-summary.ts`, `src/index.ts`)**: Added `agycraft-mcp trace-summary [--date YYYY-MM-DD] [--baseline YYYY-MM-DD] [--json]` to merge `usage.jsonl` / `rollups` with daily `traces/YYYY-MM-DD.jsonl` logs from `agycraft` and `agy-fast`, reporting request volume, token averages, KV cache hit rate, `/compact` advice adoption, and estimated HTTP upload traffic side-by-side.
- **Daily JSONL Trace Logger (`src/utils/trace-logger.ts`)**: Added local daily trace logging under `<cacheDir>/traces/YYYY-MM-DD.jsonl` (Asia/Shanghai date, 14-day retention cleanup) for `hook_guard` and `hook_check` events, including `est_http_upload_bytes` and `est_http_download_bytes`.
- **Payload & Multimodal Bloat Antipatterns (`src/analyzers/antipatterns.ts`, `src/collectors/transcript-meta.ts`)**: Added `large_tool_payload_bloat` (`>= 20 KB` tool responses) and `multimodal_history_bloat` (image blocks persisting in main-session history) diagnostics, surfacing `large_tool_payload_count`, `large_tool_payload_amplified_bytes`, `image_block_count`, and `image_amplified_bytes` in `get_saving_recommendations`.
- **`/compact` Advice Adoption Tracking (`src/cli/hook-check.ts`)**: Added `pending_advice` state tracking across turns to verify whether `SUGGEST_COMPACT` recommendations resulted in `compact_adopted` token drops.

### Changed

- **Lifecycle-Aware `/compact` Thresholds (`src/analyzers/session-lifecycle.ts`)**: Lowered `SUGGEST_COMPACT` threshold to `150K` tokens (when `>= 25` turns since last compact) and added an `8`-turn cooldown in the `180K–240K` zone to protect KV prefix caching.
- **Tiered Subagent Token Guardrails (`src/cli/hook-guard.ts`)**: Enforced `>= 150K` warning and `>= 200K` blocking on subagent `PreToolUse` calls so subagents distill and return findings before context snowballs.
- **Local Executable Preference in Hook/Setup Snippets (`src/cli/hook-manage.ts`, `src/cli/setup.ts`)**: Preferred locally built `dist/index.js` / local executable paths before falling back to `npx -y agycraft-mcp@latest`.
- **Test Coverage**: Expanded test suite to **18/18** test files and **177/177** passing tests (`tests/trace-and-bloat.test.ts`).

### Fixed

- **`agy` CLI `CHECKPOINT` Compaction Recognition (`src/collectors/transcript-meta.ts`)**: Updated `parseTranscriptLines` to recognize `type: "CHECKPOINT"` (`source: "SYSTEM"`) compaction entries, crediting the compaction step's own token usage before resetting `steps_since_last_compact`, `activeLargePayloadBytes`, and `activeImageBytes`.

## [0.4.1] - 2026-12-07

### Added

- **New `audit_environment` MCP Tool (`src/server.ts`)**: Exposed local static MCP auditing (`runMcpAudit`) and workspace rules/skills hygiene + preflight checks (`runDoctor` with `skipBinaryChecks: true`) as the 6th registered MCP tool, supporting `cwd`, `lang`, and `include_details` with zero subprocesses or secret inspection.
- **Dead Local Entrypoint Detection & Config Source Attribution (`src/analyzers/mcp-audit.ts`, `src/cli/mcp-audit.ts`)**: Added `mcp_dead_entrypoint` checks (`[DEAD ENTRYPOINT]` / `[入口失效]`) using `existsSync`/`access` on local `command` and script `args` with strict path redaction (`~/...`, `./...`, or `<external-path>`), and printed each server's `source_label` in the formatted `mcp-audit` report.
- **Automated LobeHub Marketplace Release Sync (`.github/workflows/publish.yml`, `lhm.plugin.json`)**: Integrated `lhm plugin init` + `lhm plugin update` into the GitHub release workflow alongside npm, Official MCP Registry, and Glama auto-sync.

### Changed

- **Tool Schema Descriptions & Disambiguation (`src/server.ts`)**: Added `.describe(...)` documentation to all tool `inputSchema` parameters and clarified disambiguation boundaries across `analyze_token_usage`, `diagnose_error`, and `lookup_model_guide` for MCP directory indexing and TDQS quality.
- **Test Coverage**: Expanded test suite to **17/17** test files and **170/170** passing tests, covering dead entrypoint redaction, cross-platform deduplication, and `audit_environment` end-to-end tool registration/execution.

### Fixed

- **Cross-Platform Heavy/Many-Tools Deduplication (`src/analyzers/mcp-audit.ts`)**: Deduplicated active MCP servers by server/cache identity before evaluating `mcp_heavy_schema`, `mcp_many_tools`, and `mcp_functional_overlap`, preventing duplicate warnings when the same server (e.g. `cua`) is configured across multiple clients (`agy` and `cursor`).

## [0.4.0] - 2026-12-06

### Added

- **Multi-Platform Session Collectors (`claude-code` & `codex`)**:
  - Added `src/collectors/claude-code.ts` to parse `~/.claude/projects/**/*.jsonl` with `message.id` / `requestId` streaming deduplication, `isSidechain` subagent attribution, `cache_read_input_tokens` + `cache_creation_input_tokens` mapping, `tool_use`/`tool_result` error detection, and `429` attribution.
  - Added `src/collectors/codex.ts` to parse `~/.codex/sessions/**/*.jsonl` using single-source `event_msg:token_count` (`last_token_usage`, ignoring duplicate `token_usage_record`), `parent_thread_id` / `source.subagent` attribution, `cached_input_tokens` + `reasoning_output_tokens`, and non-zero `exit_code` error attribution.
  - Extended `src/privacy.ts` (`ALLOWED_PRODUCTS` / `ALLOWED_PROVIDERS`), `src/storage/rollups.ts`, and `analyze_token_usage` (`product: "agy" | "gemini-cli" | "claude-code" | "codex" | "all"`).
- **Multi-Platform Rules & MCP Audit (`rules-hygiene.ts` & `mcp-audit.ts`)**:
  - Extended `rules-hygiene` to discover and tag `claude-code` (`CLAUDE.md`, `.claude/rules/`, `.claude/skills/`), `codex` (`~/.codex/AGENTS.md`, `~/.codex/skills/`), and `cursor` (`.cursorrules`, `.cursor/rules/*.{mdc,md}`, `.windsurfrules`).
  - Extended `mcp-audit` to parse `~/.claude.json` (global + per-project overrides), `~/.codex/config.toml` (`[mcp_servers.*]` via zero-dependency TOML section parser), and `~/.cursor/mcp.json` / `.cursor/mcp.json` with strict privacy redaction.
- **Cross-Platform `hook-guard` (`--format auto|agy|claude-code`) & `setup.ts` Snippets**:
  - Added Claude Code `PreToolUse` protocol output (`hookSpecificOutput.permissionDecision: "ask" | "allow"`), auto-detection from `hook_event_name: "PreToolUse"` / `tool_name` + `tool_input`, and Claude Code JSONL tail inspection (`tool_result` `is_error`, `isSidechain` `>=200K`).
  - Added Claude Code `PreToolUse` / `claude mcp add` and Codex `config.toml` snippets to `setup.ts`.
- **Multi-Platform Verification Suite (`verification/v0.4.0/`)**: Added real-host E2E benchmarks across AGY, Claude Code (`5` sessions / `1.85M` tokens), Codex (`25` sessions / `677.88M` tokens), and Cursor configs.

## [0.3.2] - 2026-12-06

### Added

- **PreToolUse In-Flight Circuit Breaker (`hook-guard`)**: Added `agycraft-mcp hook-guard` subcommand with strict Fail-Open (`{"decision":"allow"}` on any error/timeout/malformed stdin) and sub-100ms O(1) tail inspection. Tracks a 20-entry sliding window (`inflight_watchdog.json`, 10-min TTL, hashed args/session keys) to break consecutive polling loops (`>=3`), flags `sleep >= 5s` or async `run_command` calls missing `NotificationTimeoutSeconds`, trips on `>=3` consecutive tail transcript tool errors, and enforces `>=200K` subagent / `>=400K` main-session token circuit breaking.
- **Rules & Skills Bloat Governance (`rules_and_skills_audit` in `doctor`)**: Added `src/analyzers/rules-hygiene.ts` to scan global rules, plugin rules, project rules (`.agent/rules/`, `AGENTS.md`, `GEMINI.md`), and `SKILL.md` frontmatter vs body sizes with symlink realpath deduplication and CJK/ASCII-aware token estimation. Detects `rules_bloat`, `skill_frontmatter_bloat`, `rule_shadow_duplicate`, and `skill_body_oversize` with privacy-safe Top-5 slimming recommendations (`en` / `zh`).
- **Static MCP Token & Scope Audit (`mcp-audit` & `doctor.mcp_audit`)**: Added `src/analyzers/mcp-audit.ts` and `agycraft-mcp mcp-audit [--cwd <path>] [--lang en|zh|auto] [--json]` (plus `doctor` summary integration) to inspect Global vs Project MCP configs and AGY local schema caches (`<toolName>.json` + `instructions.md`) without spawning or proxying any MCP server. Breaks down per-turn lazy manifest tokens vs eager/on-demand full schema tokens and flags `mcp_heavy_schema`, `mcp_many_tools`, `mcp_shadow_duplicate`, `mcp_functional_overlap`, and `mcp_stale_cache` with zero credential/path leaks.
- **Verification Suite (`verification/v0.3.2/`)**: Added independent E2E verification, privacy compliance audit, and latency benchmarks for `hook-guard` and `doctor` rules/skills hygiene.

### Changed

- **Subagent Lifecycle Thresholds (`session-lifecycle.ts`)**: Removed `!is_interactive` suppression below `360K` so non-interactive subagents surface `SUGGEST_COMPACT` at `>=150K` tokens and escalate to `URGENT_ROTATE` (`subagent_anomaly: true`) at `>=200K` tokens.
- **Setup Hook Snippets (`setup.ts`)**: Added `PreToolUse` (`hook-guard`) alongside `Stop` (`hook-check`) in generated `hooks.json` configuration snippets.

## [0.3.1] - 2026-12-06

### Added

- **GitHub Sponsors & Ko-fi Funding Configuration**: Added `.github/FUNDING.yml` (`ko_fi: yuchengwang`) and stored the Ko-fi QR code in `assets/kofi-qr.png` with a direct Sponsor section in `README.md`.
- **Community & CI Infrastructure**: Added GitHub issue templates (`.github/ISSUE_TEMPLATE/`), `CONTRIBUTING.md`, and a pull-request test workflow (`.github/workflows/ci.yml`).

### Changed

- **Dynamic `serverInfo.version` & Verification Docs**: Updated `src/server.ts` to resolve `serverInfo.version` dynamically via `getPackageVersion()` (fixing a stale `"0.2.5"` string), updated the fallback version in `src/paths.ts`, and added `verification/v0.3.0/` (`ENVIRONMENT.md`, `cli-e2e-cases.md`, `mcp-e2e-cases.md`, `EVALUATION.md`).
- **Documentation Decoupling (`setup.md` & `README.md`)**: Extracted detailed installation commands, JSON configs, and sandbox isolation guides from `README.md` into `setup.md`, annotated the `v0.2.0` independent benchmark version, linked Official MCP Registry, Glama, and the DEV Community case study in `README.md`, and consolidated all release history into `CHANGELOG.md`.
- **Dependency Updates**: Bumped `zod` to `^4.6.7`, `tsup` to `^9.0.0`, `vitest` to `^5.1.2`, and updated GitHub Actions dependencies (`codeql-action` v4, `create-pull-request` v8).

## [0.3.0] - 2026-12-05

### Added

- **Subagent Token Attribution & `by_session_kind` Cost Splitting**: Added subagent vs main-session token attribution and strict USD cost conservation across `token-window`, `transcript-meta`, and `privacy` whitelist fields.
- **Project Inheritance**: Extended project-scoped attribution so subagent transcripts inherit their parent session's `project_hash`.
- **Sonar Fine-Grained Spend Diagnostics**: Added fine-grained Sonar spend diagnostics and subagent/Sonar antipattern detection in `src/analyzers/antipatterns.ts`.
- **Verification**: Verified in `verification/v0.3.0/` (`142/142` unit tests passing across 13 test files, plus CLI readonly and live MCP Stdio JSON-RPC E2E checks).

## [0.2.7] - 2026-12-05

### Added

- **Security Automation**: Added `.github/dependabot.yml` and `.github/workflows/codeql.yml` security scanning workflows.

### Changed

- **B-Tier Tool Schemas & Registry Publishing**: Refined B-tier MCP tool schemas in `src/server.ts` and updated `.github/workflows/publish.yml` to wait for npm registry propagation before publishing to the MCP Registry.

## [0.2.6] - 2026-12-05

### Added

- **MCP Registry & Glama Metadata**: Added `server.json`, `glama.json`, `.github/workflows/sync-snapshots.yml`, and automated npm + MCP Registry publishing in `.github/workflows/publish.yml`.
- **Multi-Source GitHub Data Fallback & Auto-Update Checks**: Added multi-source GitHub raw data fallback in `src/remote/snapshot-client.ts` and version update checks in `doctor` and `preflight`.

### Changed

- **Docs Decoupling**: Decoupled documentation links and updated `preflight`, `setup`, `error-diagnoser`, and `paths` handling.

## [0.2.5] - 2026-12-04

### Fixed

- **CLI Log Timestamp Parsing & Background Spend Attribution**: Fixed glog/local timestamp parsing in `src/collectors/cli-log.ts` and clarified `background_spend_warning` source attribution in `src/analyzers/antipatterns.ts` and `snapshots/channels.json`.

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
