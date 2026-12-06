# agycraft-mcp

[![npm version](https://img.shields.io/npm/v/agycraft-mcp)](https://www.npmjs.com/package/agycraft-mcp) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)<br>
[![Agycraft MCP on mcprush](https://mcprush.com/badge/agycraft-mcp/score.svg)](https://mcprush.com/to/agycraft-mcp?ref=badge) [![Glama](https://img.shields.io/badge/Glama-MCP_Directory-6366f1)](https://glama.ai/mcp/servers/YuchengWang/agycraft-mcp) [![LobeHub MCP](https://lobehub.com/badge/mcp/yuchengwang-agycraft-mcp)](https://lobehub.com/mcp/yuchengwang-agycraft-mcp)

Privacy-first local MCP server & offline CLI doctor for **Antigravity (AGY)** and **Gemini CLI** — part of the [ModelCraft](https://modelcraft.dev) open-source ecosystem. Available on [npm](https://www.npmjs.com/package/agycraft-mcp), [GitHub](https://github.com/YuchengWang/agycraft-mcp), Official MCP Registry (`io.github.YuchengWang/agycraft-mcp`), [Glama](https://glama.ai/mcp/servers/YuchengWang/agycraft-mcp), [LobeHub](https://lobehub.com/mcp/yuchengwang-agycraft-mcp), and [MCPRush](https://mcprush.com/yuchengwang/agycraft-mcp).

> **Independent community project. Not affiliated with or endorsed by Google.**
>
> **Note on Gemini CLI Support**: Google sunset personal/consumer-tier access for Gemini CLI on June 18, 2026. `agycraft-mcp` continues to maintain full Gemini CLI support (`settings.json` diagnostics, `--scope project` registration, and `OTel` telemetry) for **Gemini Code Assist Standard/Enterprise** and **paid Gemini API key** workflows. Individual developers are recommended to use **Antigravity (`agy`)**.

## Why agycraft-mcp?

- **Preflight & Hygiene (`doctor`, `preflight`)**: Catch broken `mcp_config.json`/`settings.json`, stripped secret env vars, proxy SSL issues, missing `.geminiignore`, and bloated global rules *before* your session stalls — plus a live cloud status gate.
- **Token, Rollup & Subagent Audit (`analyze_token_usage`)**: Track `5h`–`all` consumption across `summary`/`hourly`/`daily`/`weekly`/`monthly` rollups, `parent` vs subagent/Sonar cost attribution (`by_session_kind`), KV cache misses, and shadow USD cost estimates.
- **Quota-Saving Prescriptions (`get_saving_recommendations`)**: Detect long-session snowballs, runaway polling loops, heavy-model mismatches, and missing `.geminiignore` exclusions — returning `behavior_summary` and `executive_summary` in one call.
- **Error Attribution & Model Guidance (`diagnose_error`, `lookup_model_guide`, `get_ecosystem_status`)**: Diagnose 429/403/503/MCP/SSL and 4 GCP/Vertex AI fault rules with copyable fix commands, deprecation alerts, and mixed-auth quota countdowns.

## Privacy & Compliance Architecture (100% Auditable)

1. **Zero User Data Upload**: All token analysis, rollup aggregation, transcript scanning, and doctor checks run 100% locally.
2. **Strict Numeric/Metadata Whitelist**: `~/.config/agycraft/usage.jsonl` records only sanitized numeric/enum metadata (`session_hash` and `project_hash` use salted SHA-256). Prompts, responses, source code, raw paths, and emails are **never** written or logged.
3. **Zero Credential Inspection**: Credential files (`oauth_creds.json`, `application_default_credentials.json`) are checked via `existsSync` only — never read, parsed, or logged.
4. **One-Way Read-Only Snapshots**: Only performs parameterless `GET` requests to public static JSON snapshots (`jsDelivr -> GitHub Pages -> GitHub Raw` fallback, configurable via `AGYCRAFT_DATA_URL`) with bundled offline fallbacks in `snapshots/`.
5. **Zero Native Dependencies**: Pure TypeScript/JavaScript for Node 20+ (Node 22+ LTS recommended) — no native C++ build steps.

## Quick Start

```bash
npx -y agycraft-mcp@latest doctor
agy mcp add agycraft npx -y agycraft-mcp@latest
```

For full installation options, Gemini CLI / JSON config (`mcp_config.json` / `settings.json`), telemetry hooks, and sandbox isolation (`AGYCRAFT_CONFIG_DIR` / `AGYCRAFT_BRAIN_DIR`), see **[setup.md](setup.md)**.

## CLI Subcommands

| Command | Description |
| :--- | :--- |
| `agycraft-mcp` | Start Stdio MCP Server (default) |
| `agycraft-mcp doctor [--auth-mode <channel>] [--json]` | Run offline preflight, channel isolation, & context hygiene checks |
| `agycraft-mcp doctor --cost [--window 5h\|24h\|7d\|30d\|all] [--json]` | Inspect readonly cost breakdown by Canonical Model × Auth Mode (`Shadow Cost` vs `Estimated GCP / API Spend`) |
| `agycraft-mcp preflight [--json]` | Live cloud status guard against `status.json`; exits `1` on degraded/incident/429/503/timeout |
| `agycraft-mcp setup` | Print opt-in AGY Hook, Gemini CLI OTel (`logPrompts: false`), & sandbox snippets |
| `agycraft-mcp record` | Append whitelisted numeric hook payload from stdin to local JSONL |
| `agycraft-mcp clear-local-data` | Delete `~/.config/agycraft/usage.jsonl`, `.salt`, `cache/`, and `rollups/` |

## Registered MCP Tools

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `analyze_token_usage` | Token rollups, KV cache audit, & `by_session_kind` cost split | `window`, `granularity`, `product`, `scope`, `workspace_dir`, `auth_mode`, `lang` |
| `get_saving_recommendations` | Polling/snowball detection, compaction & `.geminiignore` advice | `window`, `scope`, `loopThreshold`, `transcript_path`, `workspace_dir`, `lang` |
| `diagnose_error` | Channel-isolated error attribution & copyable fix commands | `error_text` (required), `product`, `auth_mode`, `doctor_summary`, `lang` |
| `lookup_model_guide` | Model selection, orchestrator pairings, & deprecation alerts | `task`, `model_id`, `provider`, `include_history`, `lang` |
| `get_ecosystem_status` | Live upstream status, mixed-auth context, & reset countdowns | `plan`, `product`, `scope`, `workspace_dir`, `auth_mode`, `lang` |

## Development

```bash
git clone https://github.com/YuchengWang/agycraft-mcp.git && cd agycraft-mcp && pnpm install && pnpm typecheck && pnpm test && pnpm build
```

## Community Acknowledgements & Independent Benchmark (`v0.2.0`)

Special thanks to **Dr. Jessica Rudd** — Google Developer Expert (GDE) in GenAI and author of [*Data Bytes*](https://funsizedatabytes.substack.com/) — for her independent sandbox benchmark on **`v0.2.0`** in [*The Snowball Sensor: Catching Runaway AI Agent Loops Before They Burn Your Quota*](https://funsizedatabytes.substack.com/p/snowball-sensor-agycraft-mcp-modelcraft):

| Metric (`v0.2.0` Benchmark) | Unguarded Runaway Loop | With `agycraft-mcp` (`loopThreshold=4`) | Impact |
| :--- | :--- | :--- | :--- |
| Loop Termination | Turn 22 | **Turn 4** | Halted 18 turns early |
| Cumulative Input Tokens | 361,372 | **18,040** | **95.0% reduction** |
| Detection Latency (`get_saving_recommendations`) | — | **2.86 ms** | Sub-3 ms overhead |

**Case Study (`v0.3.1`)**: [*I Audited 391 Million Agent Tokens in 24 Hours — Here Is Why Mechanical `/compact` Was Burning My Quota*](https://dev.to/yucheng_wang_bbd49a825d14/i-audited-391-million-agent-tokens-in-24-hours-here-is-why-mechanical-compact-was-burning-my-19ca) (DEV Community)

## Changelog

See [CHANGELOG.md](CHANGELOG.md) or [GitHub Releases](https://github.com/YuchengWang/agycraft-mcp/releases) for full version history.

## Sponsor & Support

If `agycraft-mcp` helps save your tokens or debug agent issues faster, you can support ongoing development directly via [Ko-fi](https://ko-fi.com/yuchengwang):

<p align="left">
  <a href="https://ko-fi.com/yuchengwang">
    <img src="assets/kofi-qr.png" alt="Ko-fi QR Code (ko-fi.com/yuchengwang)" width="180" />
  </a>
</p>

## License

MIT
