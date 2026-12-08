import { getUsageLogPath } from "../paths.js";
import { resolveLocalRunnerPrefix } from "./hook-manage.js";

/**
 * Generates non-destructive, opt-in setup instructions & snippets for
 * Antigravity (AGY) and Gemini CLI. Never modifies user files automatically.
 */
export function buildSetupInstructions(): string {
  const usagePath = getUsageLogPath();
  const hookRunner = resolveLocalRunnerPrefix() ?? "npx -y agycraft-mcp@latest";
  return [
    "agycraft-mcp setup (non-destructive, opt-in instructions)",
    "================================================================",
    "No files have been modified automatically. Copy and paste only what you want.",
    "",
    "1. Register agycraft MCP Server:",
    "",
    "   Option A — Antigravity CLI (`agy`) one-liner:",
    "     agy mcp add agycraft npx -y agycraft-mcp@latest",
    "",
    "   (Local dev testing against a local ModelCraft server):",
    "     agy mcp add --env AGYCRAFT_DATA_URL=http://127.0.0.1:4321/data/v1 agycraft npx -y agycraft-mcp@latest",
    "",
    "   Option B — Antigravity IDE (~/.gemini/antigravity/mcp_config.json)",
    "   or Gemini CLI (~/.gemini/settings.json):",
    "",
    JSON.stringify(
      {
        mcpServers: {
          agycraft: {
            command: "npx",
            args: ["-y", "agycraft-mcp@latest"],
          },
        },
      },
      null,
      2,
    ),
    "",
    "   Option C — Claude Code (`claude mcp add`) & Codex CLI (`~/.codex/config.toml`):",
    "     claude mcp add agycraft -- npx -y agycraft-mcp@latest",
    "",
    "     # ~/.codex/config.toml",
    "     [mcp_servers.agycraft]",
    "     command = \"npx\"",
    "     args = [\"-y\", \"agycraft-mcp@latest\"]",
    "",
    "2. (Optional) Enable Privacy-Safe Gemini CLI OpenTelemetry outfile (exact token & model metrics)",
    "   Add to ~/.gemini/settings.json (logPrompts MUST remain false):",
    "",
    JSON.stringify(
      {
        telemetry: {
          enabled: true,
          target: "local",
          otlpEndpoint: "",
          logPrompts: false,
          outfile: "~/.gemini/telemetry_stats.jsonl",
        },
      },
      null,
      2,
    ),
    "",
    "3. (Optional) Antigravity CLI Hook Recorder & PreToolUse Guard:",
    "   Add to ~/.gemini/config/hooks.json (leaves statusLine untouched):",
    "",
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: `${hookRunner} hook-guard --lang auto`,
                  timeout: 3000,
                },
              ],
            },
          ],
          PostInvocation: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: `${hookRunner} record`,
                  timeout: 3000,
                },
              ],
            },
          ],
          Stop: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: `${hookRunner} hook-check --lang auto`,
                  timeout: 3000,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "",
    `   Whitelisted numeric records are stored locally at: ${usagePath}`,
    "   (Strict whitelist: ts, provider, product, session_hash, model, input_tokens,",
    "    output_tokens, context_used_pct, tool_calls, turn_index, error_code.",
    "    Prompts, code, paths, and emails are NEVER written or uploaded.)",
    "   Note: AGY PostInvocation hooks may only capture invocation timestamps/counts",
    "   if token/model fields aren't emitted, whereas Gemini CLI OTel (step 2)",
    "   provides exact token/model metrics.",
    "",
    "   Claude Code PreToolUse Guard (~/.claude/settings.json):",
    "",
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: `${hookRunner} hook-guard --format claude-code --lang auto`,
                  timeout: 3000,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "",
    "4. (Optional) Project-Scoped Sandbox Isolation (zero global ~/.config/agycraft writes):",
    "   Set AGYCRAFT_CONFIG_DIR to isolate usage.jsonl, .salt, and cache/ inside your repo/sandbox:",
    "     export AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft",
    "",
    "   CLI one-liners:",
    "     Gemini CLI (supports --scope project):",
    "       gemini mcp add --scope project --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp@latest",
    "     Antigravity CLI:",
    "       agy mcp add --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp@latest",
    "",
    "   Example sandboxed settings.json / mcp_config.json:",
    JSON.stringify(
      {
        mcpServers: {
          agycraft: {
            command: "npx",
            args: ["-y", "agycraft-mcp@latest"],
            env: {
              AGYCRAFT_CONFIG_DIR: "./sandbox_repo/.agycraft",
            },
          },
        },
        toolPermission: "proceed-in-sandbox",
      },
      null,
      2,
    ),
    "   Note: \"toolPermission\": \"proceed-in-sandbox\" is an Antigravity top-level settings.json",
    "   permission field (sibling to \"mcpServers\"). `agy mcp add` / `gemini mcp add` do not",
    "   write this field automatically; add it manually at the top level if needed.",
    "",
    "5. Verify & Clear Local Data Anytime:",
    "   npx -y agycraft-mcp@latest doctor",
    "   npx -y agycraft-mcp@latest preflight",
    "   npx -y agycraft-mcp@latest clear-local-data",
  ].join("\n");
}
