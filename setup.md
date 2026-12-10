# Setup & Installation Guide

Complete installation, client registration, telemetry, and sandbox isolation guide for `agycraft-mcp`.

> See [README.md](README.md) for architecture overview, CLI subcommands, and MCP tool specifications.

## 1. Run Offline Preflight Doctor & Live Status Guard

```bash
# Run directly with npx (no global install required)
npx -y agycraft-mcp@latest doctor
npx -y agycraft-mcp@latest preflight

# Or install globally (and upgrade anytime with `agycraft-mcp upgrade`)
npm install -g agycraft-mcp
agycraft-mcp doctor
agycraft-mcp preflight
agycraft-mcp upgrade --dry-run
```

## 2. Add to Antigravity CLI (`agy`), Gemini CLI (`gemini`), or JSON Config (`mcp_config.json` / `settings.json`)

**Antigravity CLI (`agy`) & Gemini CLI (`gemini`) one-liners:**

```bash
# Antigravity CLI
agy mcp add agycraft npx -y agycraft-mcp@latest

# Gemini CLI (project-scoped)
gemini mcp add --scope project agycraft npx -y agycraft-mcp@latest
```

*(For local dev testing against a local ModelCraft server: `agy mcp add --env AGYCRAFT_DATA_URL=http://127.0.0.1:4321/data/v1 agycraft npx -y agycraft-mcp@latest`)*

**Or JSON config (`~/.gemini/antigravity/mcp_config.json` / `~/.gemini/settings.json`):**

```json
{
  "mcpServers": {
    "agycraft": {
      "command": "npx",
      "args": ["-y", "agycraft-mcp@latest"]
    }
  }
}
```

> **Tip (Always-Fresh Auto-Update via `npx`)**: To force `npx` to check the npm registry for newer `@latest` releases on every client restart (falling back to local cache when offline), use `["-y", "--prefer-online", "agycraft-mcp@latest"]`.

## 3. Optional: View Non-Destructive Telemetry Setup Snippets

```bash
npx -y agycraft-mcp@latest setup
```

## 4. Clear All Local Data Anytime

```bash
npx -y agycraft-mcp@latest clear-local-data
```

## 5. Project-Scoped Sandbox Isolation (`AGYCRAFT_CONFIG_DIR` & `AGYCRAFT_BRAIN_DIR`)

To evaluate `agycraft-mcp` in an isolated repo/sandbox with zero writes to `~/.config/agycraft` and zero scans of global `~/.gemini/antigravity-cli/brain`, set `AGYCRAFT_CONFIG_DIR` (which automatically skips global brain scanning unless `AGYCRAFT_BRAIN_DIR` is explicitly provided, or set `AGYCRAFT_BRAIN_DIR=none` to disable explicitly):

**CLI one-liners:**

```bash
# Gemini CLI (supports --scope project)
gemini mcp add --scope project --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp@latest

# Antigravity CLI
agy mcp add --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp@latest

# Shell sandbox isolation for CLI commands
AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft AGYCRAFT_BRAIN_DIR=none npx -y agycraft-mcp@latest doctor
```

**Or JSON config (`~/.gemini/settings.json` / `.gemini/settings.json`):**

```json
{
  "mcpServers": {
    "agycraft": {
      "command": "npx",
      "args": ["-y", "agycraft-mcp@latest"],
      "env": {
        "AGYCRAFT_CONFIG_DIR": "./sandbox_repo/.agycraft"
      }
    }
  },
  "toolPermission": "proceed-in-sandbox"
}
```

> **Note:** `"toolPermission": "proceed-in-sandbox"` is an Antigravity top-level `settings.json` permission field (sibling to `"mcpServers"`, not nested inside `mcpServers.agycraft`). `agy mcp add` and `gemini mcp add` do not write this field automatically—add it manually at the top level of your config file if needed.
