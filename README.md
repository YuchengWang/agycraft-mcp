# agycraft-mcp

[![npm version](https://img.shields.io/npm/v/agycraft-mcp)](https://www.npmjs.com/package/agycraft-mcp) [![npm downloads](https://img.shields.io/npm/dm/agycraft-mcp)](https://www.npmjs.com/package/agycraft-mcp) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![GitHub Discussions](https://img.shields.io/github/discussions/YuchengWang/agycraft-mcp)](https://github.com/YuchengWang/agycraft-mcp/discussions)<br>
[![Agycraft MCP on mcprush](https://mcprush.com/badge/agycraft-mcp/score.svg)](https://mcprush.com/to/agycraft-mcp?ref=badge) [![LobeHub MCP](https://lobehub.com/badge/mcp/yuchengwang-agycraft-mcp)](https://lobehub.com/mcp/yuchengwang-agycraft-mcp) [![M8ven Score](https://m8ven.ai/badge/mcp/yuchengwang/agycraft-mcp)](https://m8ven.ai/mcp/yuchengwang/agycraft-mcp?s=readme) [![FreeMCP Score](https://freemcp.net/badge/yuchengwang-agycraft.svg)](https://freemcp.net/mcp-servers/yuchengwang-agycraft/)<br>
[![Official MCP Registry](https://img.shields.io/badge/MCP_Registry-Official-0f172a)](https://registry.modelcontextprotocol.io/?q=agycraft-mcp) [![Glama](https://img.shields.io/badge/Glama-MCP_Directory-6366f1)](https://glama.ai/mcp/servers/YuchengWang/agycraft-mcp) [![io.github.YuchengWang/agycraft-mcp sur L’Agora](https://lagora.dev/badge/io.github.yuchengwang/agycraft-mcp.svg)](https://lagora.dev/fiche/io.github.yuchengwang/agycraft-mcp) [![Agensi](https://img.shields.io/badge/Agensi-Skill_Marketplace-0ea5e9)](https://www.agensi.io/skills/antigravity-gemini-cli-doctor-token-auditor) [![FindMCP](https://img.shields.io/badge/FindMCP-Listed-10b981)](https://findmcp.dev/servers/io-github-yuchengwang-agycraft-mcp) [![AI-Powered](https://img.shields.io/badge/AI--Powered-MCP_Directory-8b5cf6)](https://ai-powered.com/mcp/agycraft-mcp)

Privacy-first local MCP server, runtime circuit breaker & offline CLI doctor built specifically for **Antigravity (`agy`)** — Layer 2 of the [ModelCraft 4-Layer MCP Suite](https://modelcraft.dev/mcp/#agycraft-mcp). Available on [npm](https://www.npmjs.com/package/agycraft-mcp), [GitHub](https://github.com/YuchengWang/agycraft-mcp), and [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=agycraft-mcp) (`io.github.YuchengWang/agycraft-mcp`).

> **Independent community project. Not affiliated with or endorsed by Google.**

## Instant 24h Quota Audit (Zero Install, 100% Local)

> **Privacy-First**: Reads local numeric metadata only. Zero prompts, source code, or file paths ever leave your machine.

```bash
npx -y agycraft-mcp@latest doctor --cost --window 24h
```

```text
agycraft doctor — Offline Preflight & Cost Audit (Zero Data Upload)
──────────────────────────────────────────────────────────────────────
[PASS] Node.js runtime: v22.x (>= 20 required, zero native deps)
[PASS] Rules & MCP audit: AGY workspace, global plugins & .geminiignore checked
[PASS] PreToolUse hook-guard: polling/sleep/high-watermark read/image guard ready
[COST] 24h Shadow Cost & KV Cache audit computed locally (0 keys read)
```

> **Independent Benchmark (GenAI GDE)**: Cut runaway loop input tokens by **95.0%** (Turn 22 → Turn 4, `361,372 → 18,040` tokens) in **2.86 ms** — [see benchmark details](#community-acknowledgements--independent-benchmark-v020).

## Why agycraft-mcp?

- **Preflight, Rules & MCP Hygiene**: Catch broken configs, dead local MCP entrypoints, bloated rules (`AGENTS.md`, `.agent/rules/`, `SKILL.md`), heavy schemas, and idle/zombie MCP servers (`0 calls/7d`) in **AGY** *before* your session stalls — without proxying or spawning any server.
- **In-Flight `PreToolUse` Circuit Breaker**: Real-time Fail-Open watchdog for **AGY** that halts consecutive polling loops (`>=3`), `sleep`/missing-timeout calls, consecutive tail errors, `>=150K` main-session image/unbounded-read spikes, and `>=200K` subagent / `>=400K` main-session token spikes.
- **Token, KV Cache & Compaction ROI Audit**: Track `5h`–`all` consumption in **AGY**, with `parent` vs subagent attribution (`by_session_kind`), live KV cache warmth/TTL telemetry, `tmp/handoff*.md` rotation checks, `/compact` ROI (drop % & re-bloat detection), and shadow USD cost estimates.
- **Quota-Saving Prescriptions**: Detect long-session snowballs, runaway loops, heavy-model mismatches, and missing `.geminiignore` exclusions — returning `behavior_summary` and `executive_summary` in one call.
- **Error Attribution & Model Guidance**: Diagnose `429`/`403`/`503`/MCP/SSL and GCP/Vertex AI faults with copyable fix commands, deprecation alerts, and mixed-auth quota countdowns.

![Closed-Loop Guardrail Architecture & Live /compact Impact](assets/context-traffic-benchmark-v042.jpg)

## Scope: Built for Antigravity (`agy`)

- **Focused on `agy`**: `agycraft-mcp` is designed, tuned, and verified for **Antigravity (`agy`)** (`~/.gemini/antigravity-cli/brain/`, `~/.gemini/config/plugins/`, `.agent/`, `mcp/`). It runs on pure TypeScript/JavaScript for Node.js `>=20` (zero native C++ dependencies; CI and host E2E verified on Linux).
- **Other Environments**: Other AI coding environments (such as Claude Code, Codex CLI, Gemini CLI, Cursor, or Windsurf) have **not been strictly tested** and are not actively expanded or maintained. While some legacy local file parsers remain in the codebase, only **Antigravity (`agy`)** is supported as the target runtime.

> **Contributions**: Bug reports and PRs focused on **Antigravity (`agy`)** are welcome in **[GitHub Discussions](https://github.com/YuchengWang/agycraft-mcp/discussions)** — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Privacy & Compliance Architecture (100% Auditable)

1. **Zero User Data Upload**: All token analysis, rollup aggregation, transcript scanning, and doctor checks run 100% locally.
2. **Strict Numeric/Metadata Whitelist**: `~/.config/agycraft/usage.jsonl` records only sanitized numeric/enum metadata (`session_hash` and `project_hash` use salted SHA-256). Prompts, responses, source code, raw paths, and emails are **never** written or logged.
3. **Zero Credential Inspection**: Credential files (`oauth_creds.json`, `application_default_credentials.json`) are checked via `existsSync` only — never read, parsed, or logged.
4. **One-Way Read-Only Snapshots**: Only performs parameterless `GET` requests to public static JSON snapshots (`jsDelivr -> GitHub Pages -> GitHub Raw` fallback, configurable via `AGYCRAFT_DATA_URL`) with bundled offline fallbacks in `snapshots/`.
5. **Zero Native Dependencies**: Pure TypeScript/JavaScript for Node 20+ (Node 22+ LTS recommended) — no native C++ build steps.

See [PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md) for full details on local data inspected, read-only snapshot endpoints, and vulnerability reporting.

## Quick Start

```bash
# 1. Offline health & 24h quota audit (zero install)
npx -y agycraft-mcp@latest doctor --cost --window 24h

# 2. Register MCP server & install automatic runtime hooks in agy
agy mcp add agycraft npx -y agycraft-mcp@latest
npx -y agycraft-mcp@latest hook install --apply
```

Once installed, `hook-guard` (`PreToolUse`) and `hook-check` (`PostInvocation`) run automatically in `agy`.

- **User Guide (Prompt Recipes, Guardrails & Full Command Reference)**: **[USER_GUIDE.md](USER_GUIDE.md)**
- **Advanced Setup, Sandbox Isolation & JSON Config**: **[setup.md](setup.md)**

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

**Case Study (`v0.4.2`)**: [*Why Your AI Coding Agent Burns 1 GB of Upload Traffic a Day — And How We Cut Context Bloat by 89%*](https://dev.to/yucheng_wang_bbd49a825d14/why-your-ai-coding-agent-burns-1-gb-of-upload-traffic-a-day-and-how-we-cut-context-bloat-by-89-59e4) (DEV Community)

| Metric (`v0.4.2` Live `/compact` Trace) | Before `/compact` (Peak) | After `/compact` (Next Turn) | Impact |
| :--- | ---: | ---: | :--- |
| `current_input_tokens` | 220,816 (`196` turns) | **23,373** | **-89.4%** |
| Estimated HTTP Upload (`est_http_upload_bytes`) | ~970.4 KB/req | **~102.7 KB/req** | **-868 KB/req** |
| KV Cache Hit Rate (`recent_cache_hit_pct`) | 98.8% | 63.6% → **89.6%–90.0%** | Stabilized in 1 turn |

## Part of the ModelCraft 4-Layer Agent Stack

`agycraft-mcp` is the MIT open-source diagnostics layer of the [ModelCraft MCP Suite](https://modelcraft.dev/mcp/). If your team also needs workspace acceleration, Scheme C Chrome DevTools proxying, or isolated desktop automation:

| Layer | Module | Access | Purpose |
| :--- | :--- | :--- | :--- |
| **Layer 1** | `modelcraft-fast` | [Custom Collab](https://modelcraft.dev/mcp/#modelcraft-fast) | Batch search/edits, `<=8.8KB` response cap & `--cli` swarm mode (`-33.7%` turns, `-31.5%` quota) |
| **Layer 2** | **`agycraft-mcp`** | **MIT Open Source** | Local token/KV cache audit, `PreToolUse` circuit breaker & offline CLI doctor |
| **Layer 3** | `modelcraft-chrome-devtools` | [Custom Collab](https://modelcraft.dev/mcp/#modelcraft-chrome-devtools) | Production-hardened Chrome DevTools fork with `--cuaProxy` & low-token DOM/network inspection |
| **Layer 4** | `modelcraft-cua` | [Custom Collab](https://modelcraft.dev/mcp/#modelcraft-cua) | Isolated Xvfb virtual-screen Computer-Use driver & zero-plaintext 2FA/TOTP orchestration |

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
