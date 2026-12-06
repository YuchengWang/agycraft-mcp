# Multi-Platform MCP Server End-to-End Cases (`v0.4.0`)

## `analyze_token_usage` on Real Host Claude Code & Codex CLI Logs
- **Env**: `AGYCRAFT_READONLY=1`, `AGYCRAFT_CONFIG_DIR=/tmp/agycraft-e2e-multi`, `AGYCRAFT_CLAUDE_DIR=~/.claude/projects`, `AGYCRAFT_CODEX_DIR=~/.codex/sessions`

| Product | Window | Latency | Sessions | Records | Total Tokens | Input (Uncached / Cache Read) | Output Tokens | Models & Subagents |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`claude-code`** | `30d` | `16 ms` | `4` | `28` | `1,051,851` | `1,036,846` (`110,746` / `926,100`) | `15,005` | `claude-haiku-5-5`; `parent`: `4` |
| **`claude-code`** | `all` | `8 ms` | `5` | `40` | `1,853,288` | `1,829,888` (`272,954` / `1,556,934`) | `23,400` | `claude-haiku-5-5`, `claude-sonnet-5-5`; `parent`: `5` |
| **`codex`** | `30d` | `442 ms` | `0` | `0` | `0` | `0` | `0` | No host Codex sessions in last 30d (latest `2026-10-28`) |
| **`codex`** | `all` | `462 ms` | `25` | `4,746` | `677,881,488` | `675,280,171` (`38,247,367` / `637,032,804`) | `2,601,317` | 7 models (`gemini-3.8-flash`, `gpt-6.1-sol`, etc.); `parent`: `25`, `user_subagent`: `1` (`367,439` tok) |
| **`all`** | `30d` | `385 ms` | `4` | `28` | `1,051,851` | — | — | Unified multi-platform rollup |
| **`all`** | `all` | `433 ms` | `30` | `4,786` | `679,734,776` | `677,110,059` (`38,520,321` / `638,589,738`) | `2,624,717` | 9 models; `parent`: `30`, `user_subagent`: `1` |

- **Privacy Audit (all MCP payloads)**: `0` occurrences of `/home/`, `/Users/`, `ycwang`, `prompt`, or `rollout`.
- **Sandbox Isolation Note**: Setting `AGYCRAFT_CONFIG_DIR` without `AGYCRAFT_CLAUDE_DIR` / `AGYCRAFT_CODEX_DIR` intentionally isolates collectors (`0` host records leaked into isolated test sandboxes).
