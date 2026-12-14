import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeMcpAudit } from "../src/analyzers/mcp-audit.js";
import { formatMcpAuditReport, runMcpAudit } from "../src/cli/mcp-audit.js";
import { runDoctor } from "../src/cli/doctor.js";

describe("mcp-audit analyzer & CLI", () => {
  let rootDir: string;
  let geminiDir: string;
  let projectDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "agycraft-mcp-audit-"));
    geminiDir = join(rootDir, "home", ".gemini");
    projectDir = join(rootDir, "workspace", "my-repo");
    await mkdir(join(geminiDir, "config", "plugins", "agy-fast"), { recursive: true });
    await mkdir(join(geminiDir, "antigravity"), { recursive: true });
    await mkdir(join(geminiDir, "antigravity-ide"), { recursive: true });
    await mkdir(join(geminiDir, "antigravity-cli", "mcp"), { recursive: true });
    await mkdir(join(geminiDir, "antigravity", "mcp"), { recursive: true });
    await mkdir(join(projectDir, ".agent", "plugins", "fin-kb"), { recursive: true });
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("discovers global vs project MCPs, matches exact & plugin caches, and models lazy vs eager tokens", async () => {
    // Global config
    await writeFile(
      join(geminiDir, "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          cua: {
            command: "/usr/bin/node",
            args: ["/secret/path/cua.js"],
            env: { API_KEY: "super-secret-value-123" },
          },
          disabled_srv: {
            command: "npx",
            args: ["disabled"],
          },
        },
      }),
      "utf8",
    );

    // Enablement override disables disabled_srv
    await writeFile(
      join(geminiDir, "mcp-server-enablement.json"),
      JSON.stringify({
        disabled_srv: { enabled: false },
      }),
      "utf8",
    );

    // Global plugin
    await writeFile(
      join(geminiDir, "config", "plugins", "agy-fast", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          fast: {
            command: "node",
            args: ["fast.mjs"],
            eager: true,
          },
        },
      }),
      "utf8",
    );

    // Project .mcp.json
    await writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          chrome_devtools: {
            command: "npx",
            args: ["chrome-devtools-mcp"],
          },
        },
      }),
      "utf8",
    );

    // Project plugin
    await writeFile(
      join(projectDir, ".agent", "plugins", "fin-kb", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "fin-kb": {
            command: "python3",
            args: ["kb.py"],
          },
        },
      }),
      "utf8",
    );

    // Cached schemas: cua (exact, 6 tools -> lazy)
    const cuaCache = join(geminiDir, "antigravity-cli", "mcp", "cua");
    await mkdir(cuaCache, { recursive: true });
    for (let i = 1; i <= 6; i += 1) {
      await writeFile(
        join(cuaCache, `tool_${i}.json`),
        JSON.stringify({ name: `tool_${i}`, description: "x".repeat(i * 100) }),
        "utf8",
      );
    }
    await writeFile(join(cuaCache, "instructions.md"), "# CUA\nUse carefully.\n", "utf8");

    // Cached schemas: agy-fast_fast (plugin_server, 2 tools, eager)
    const fastCache = join(geminiDir, "antigravity-cli", "mcp", "agy-fast_fast");
    await mkdir(fastCache, { recursive: true });
    await writeFile(
      join(fastCache, "batch_search.json"),
      JSON.stringify({ name: "batch_search", description: "a".repeat(400) }),
      "utf8",
    );
    await writeFile(
      join(fastCache, "apply_edits.json"),
      JSON.stringify({ name: "apply_edits", description: "b".repeat(800) }),
      "utf8",
    );

    // Cached schemas: chrome_devtools (in antigravity/mcp fallback, 5 tools -> lazy)
    const devtoolsCache = join(geminiDir, "antigravity", "mcp", "chrome_devtools");
    await mkdir(devtoolsCache, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(
        join(devtoolsCache, `cd_${i}.json`),
        JSON.stringify({ name: `cd_${i}`, description: "d".repeat(200) }),
        "utf8",
      );
    }

    // Cached schemas: fin-kb_fin-kb
    const finKbCache = join(geminiDir, "antigravity-cli", "mcp", "fin-kb_fin-kb");
    await mkdir(finKbCache, { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(
        join(finKbCache, `kb_${i}.json`),
        JSON.stringify({ name: `kb_${i}`, description: "k".repeat(160) }),
        "utf8",
      );
    }

    const report = await analyzeMcpAudit({
      cwd: projectDir,
      homeDir: join(rootDir, "home"),
      geminiDir,
      locale: "en",
    });

    expect(report.global.configured_count).toBe(3); // cua, disabled_srv, fast
    expect(report.global.enabled_count).toBe(2); // cua, fast
    expect(report.project.configured_count).toBe(2); // chrome_devtools, fin-kb
    expect(report.project.enabled_count).toBe(2);
    expect(report.combined.active_servers).toBe(4);
    expect(report.combined.total_tools).toBe(6 + 2 + 5 + 5);

    const cua = report.global.servers.find((s) => s.name === "cua")!;
    expect(cua.loading_mode).toBe("lazy");
    expect(cua.tool_count).toBe(6);
    expect(cua.instructions_tokens).toBeGreaterThan(0);
    expect(cua.lazy_manifest_tokens_per_turn).toBeGreaterThan(0);
    expect(cua.effective_per_turn_tokens).toBe(cua.lazy_manifest_tokens_per_turn);
    expect(cua.on_demand_load_tokens).toBe(cua.full_schema_tokens + cua.instructions_tokens);
    expect(cua.top_heavy_tools[0]?.name).toBe("tool_6");

    const fast = report.global.servers.find((s) => s.name === "fast")!;
    expect(fast.loading_mode).toBe("eager");
    expect(fast.cache_dir_name).toBe("agy-fast_fast");
    expect(fast.effective_per_turn_tokens).toBe(fast.on_demand_load_tokens);

    const disabled = report.global.servers.find((s) => s.name === "disabled_srv")!;
    expect(disabled.enabled).toBe(false);
    expect(disabled.effective_per_turn_tokens).toBe(0);

    expect(report.combined.estimated_lazy_savings_tokens).toBeGreaterThan(0);
    expect(report.functional_overlaps).toContainEqual(["cua", "chrome_devtools"]);
    expect(report.checks.map((c) => c.id)).toContain("mcp_functional_overlap");

    // Privacy check: no secrets, commands, args, or raw tmp paths leaked
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("super-secret-value-123");
    expect(serialized).not.toContain("/secret/path/cua.js");
    expect(serialized).not.toContain(rootDir);
  });

  it("detects heavy schemas, many tools, shadow duplicates, and stale caches with en/zh formatting", async () => {
    await writeFile(
      join(geminiDir, "antigravity", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          mega_mcp: { command: "node", args: ["mega.js"] },
          shared_srv: { command: "node", args: ["shared.js"] },
        },
      }),
      "utf8",
    );

    await writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared_srv: { command: "node", args: ["local-shared.js"] },
        },
      }),
      "utf8",
    );

    // mega_mcp with 22 tools and > 25,000 tokens -> error + mcp_many_tools
    const megaCache = join(geminiDir, "antigravity-cli", "mcp", "mega_mcp");
    await mkdir(megaCache, { recursive: true });
    for (let i = 1; i <= 22; i += 1) {
      await writeFile(
        join(megaCache, `mega_tool_${i}.json`),
        JSON.stringify({ name: `mega_tool_${i}`, schema: "x".repeat(5_000) }),
        "utf8",
      );
    }

    // Stale unreferenced cache
    const staleCache = join(geminiDir, "antigravity-cli", "mcp", "orphan_mcp");
    await mkdir(staleCache, { recursive: true });
    await writeFile(join(staleCache, "old_tool.json"), JSON.stringify({ name: "old_tool" }), "utf8");

    const reportZh = await runMcpAudit({
      cwd: projectDir,
      homeDir: join(rootDir, "home"),
      geminiDir,
      lang: "zh",
    });

    const checkIds = reportZh.checks.map((c) => c.id);
    expect(checkIds).toContain("mcp_heavy_schema");
    expect(checkIds).toContain("mcp_many_tools");
    expect(checkIds).toContain("mcp_shadow_duplicate");
    expect(checkIds).toContain("mcp_stale_cache");

    const heavyCheck = reportZh.checks.find((c) => c.id === "mcp_heavy_schema")!;
    expect(heavyCheck.severity).toBe("error");
    expect(reportZh.shadow_duplicates).toEqual(["shared_srv"]);
    expect(reportZh.stale_caches.map((s) => s.name)).toEqual(["orphan_mcp"]);

    const formattedZh = formatMcpAuditReport(reportZh, "zh");
    expect(formattedZh).toContain("Token 消耗机制说明");
    expect(formattedZh).toContain("双维总览 (Global vs Project)");
    expect(formattedZh).toContain("未引用本地缓存");
    expect(formattedZh).not.toContain(rootDir);

    const formattedEn = formatMcpAuditReport(reportZh, "en");
    expect(formattedEn).toContain("How Tokens Are Consumed:");
    expect(formattedEn).toContain("Global vs Project Breakdown:");
    expect(formattedEn).toContain("Unreferenced Cached Schemas");
  });

  it("integrates lightweight mcp_audit summary and heavy/shadow checks into doctor", async () => {
    await writeFile(
      join(geminiDir, "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          dup_srv: { command: "node" },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          dup_srv: { command: "node" },
        },
      }),
      "utf8",
    );

    const doctorReport = await runDoctor({
      cwd: projectDir,
      homeDir: join(rootDir, "home"),
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      brainDir: null,
    });

    expect(doctorReport.mcp_audit).toBeDefined();
    expect(doctorReport.mcp_audit?.global_enabled).toBe(1);
    expect(doctorReport.mcp_audit?.project_enabled).toBe(1);
    expect(doctorReport.mcp_audit?.shadow_duplicates).toEqual(["dup_srv"]);
    expect(doctorReport.checks.map((c) => c.id)).toContain("mcp_shadow_duplicate");
  });

  it("audits Claude Code, Codex TOML, and Cursor MCPs with platform tags and strict redaction", async () => {
    const homeDir = join(rootDir, "home");
    const claudeJsonPath = join(homeDir, ".claude.json");
    const codexConfigPath = join(homeDir, ".codex", "config.toml");
    const cursorMcpPath = join(homeDir, ".cursor", "mcp.json");
    await mkdir(join(homeDir, ".codex"), { recursive: true });
    await mkdir(join(homeDir, ".cursor"), { recursive: true });
    await mkdir(join(projectDir, ".cursor"), { recursive: true });

    // Claude Code ~/.claude.json (global + project + disabledMcpjsonServers)
    await writeFile(
      claudeJsonPath,
      JSON.stringify({
        mcpServers: {
          claude_global_srv: {
            command: "/usr/local/bin/secret-claude-cmd",
            args: ["--token", "CLAUDE_SECRET_TOKEN_111"],
            env: { CLAUDE_API_KEY: "CLAUDE_ENV_SECRET_222" },
          },
        },
        projects: {
          [projectDir]: {
            disabledMcpjsonServers: ["disabled_by_claude_proj"],
            enabledMcpjsonServers: ["enabled_mcpjson_srv"],
            mcpServers: {
              claude_proj_srv: {
                command: "npx",
                args: ["proj-mcp", "--key", "CLAUDE_PROJ_SECRET_333"],
              },
            },
          },
        },
      }),
      "utf8",
    );

    // Project .mcp.json with one server disabled by ~/.claude.json disabledMcpjsonServers
    await writeFile(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          disabled_by_claude_proj: { command: "node", args: ["a.js"] },
          enabled_mcpjson_srv: { command: "node", args: ["b.js"] },
        },
      }),
      "utf8",
    );

    // Codex ~/.codex/config.toml (quoted & unquoted sections, subtable, secrets)
    await writeFile(
      codexConfigPath,
      [
        "[model_providers.openai]",
        'base_url = "https://api.example.com"',
        "",
        "[mcp_servers.codex_context7]",
        'command = "/opt/codex/secret-bin"',
        'args = ["--api-key", "CODEX_SECRET_ARG_444"]',
        'bearer_token_env_var = "CODEX_BEARER_SECRET_555"',
        "enabled = true",
        "",
        "[mcp_servers.codex_context7.env]",
        'SECRET_KEY = "CODEX_ENV_SECRET_666"',
        "enabled = false",
        "",
        '[mcp_servers."codex-disabled-srv"]',
        'command = "python3"',
        "disabled = true",
      ].join("\n"),
      "utf8",
    );

    // Cursor global & project mcp.json
    await writeFile(
      cursorMcpPath,
      JSON.stringify({
        mcpServers: {
          cursor_global_srv: {
            command: "node",
            args: ["/secret/cursor/global.js"],
            env: { CURSOR_TOKEN: "CURSOR_SECRET_777" },
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      join(projectDir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          cursor_proj_srv: {
            url: "https://mcp.example.com/sse",
            headers: { Authorization: "Bearer CURSOR_HEADER_SECRET_888" },
          },
        },
      }),
      "utf8",
    );

    const report = await runMcpAudit({
      cwd: projectDir,
      homeDir,
      geminiDir,
      claudeJsonPath,
      codexConfigPath,
      cursorMcpPath,
      lang: "en",
    });

    // Global: claude_global_srv, codex_context7, codex-disabled-srv, cursor_global_srv
    expect(report.global.configured_count).toBe(4);
    expect(report.global.enabled_count).toBe(3);

    const claudeGlobal = report.global.servers.find((s) => s.name === "claude_global_srv")!;
    expect(claudeGlobal.platform).toBe("claude-code");
    expect(claudeGlobal.consumption_mechanism).toBe("remote_or_unprobed_schema");

    const codexEnabled = report.global.servers.find((s) => s.name === "codex_context7")!;
    expect(codexEnabled.platform).toBe("codex");
    expect(codexEnabled.enabled).toBe(true);
    expect(codexEnabled.consumption_mechanism).toBe("remote_or_unprobed_schema");

    const codexDisabled = report.global.servers.find((s) => s.name === "codex-disabled-srv")!;
    expect(codexDisabled.platform).toBe("codex");
    expect(codexDisabled.enabled).toBe(false);

    const cursorGlobal = report.global.servers.find((s) => s.name === "cursor_global_srv")!;
    expect(cursorGlobal.platform).toBe("cursor");

    // Project: disabled_by_claude_proj (disabled), enabled_mcpjson_srv (enabled), claude_proj_srv (enabled), cursor_proj_srv (enabled)
    expect(report.project.configured_count).toBe(4);
    expect(report.project.enabled_count).toBe(3);

    const disabledProj = report.project.servers.find((s) => s.name === "disabled_by_claude_proj")!;
    expect(disabledProj.enabled).toBe(false);

    const claudeProj = report.project.servers.find((s) => s.name === "claude_proj_srv")!;
    expect(claudeProj.platform).toBe("claude-code");

    const cursorProj = report.project.servers.find((s) => s.name === "cursor_proj_srv")!;
    expect(cursorProj.platform).toBe("cursor");
    expect(cursorProj.consumption_mechanism).toBe("remote_or_unprobed_schema");

    const formattedEn = formatMcpAuditReport(report, "en");
    expect(formattedEn).toContain("[claude-code | global |");
    expect(formattedEn).toContain("[codex | global |");
    expect(formattedEn).toContain("[cursor | project |");

    const formattedZh = formatMcpAuditReport(report, "zh");
    expect(formattedZh).toContain("[claude-code | project |");
    expect(formattedZh).toContain("[codex | global |");

    // Strict privacy redaction: zero secrets, commands, args, or raw tmp paths
    const serialized = JSON.stringify(report) + formattedEn + formattedZh;
    for (const secret of [
      rootDir,
      "secret-claude-cmd",
      "CLAUDE_SECRET_TOKEN_111",
      "CLAUDE_ENV_SECRET_222",
      "CLAUDE_PROJ_SECRET_333",
      "/opt/codex/secret-bin",
      "CODEX_SECRET_ARG_444",
      "CODEX_BEARER_SECRET_555",
      "CODEX_ENV_SECRET_666",
      "/secret/cursor/global.js",
      "CURSOR_SECRET_777",
      "CURSOR_HEADER_SECRET_888",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("detects dead local entrypoints, deduplicates cross-platform heavy warnings, and prints source_label", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "agycraft-mcp-dead-"));
    try {
      const homeDir = join(tmpRoot, "home");
      const geminiDir = join(homeDir, ".gemini");
      const agyDir = join(geminiDir, "antigravity");
      const cursorDir = join(homeDir, ".cursor");
      const cacheDir = join(geminiDir, "antigravity-cli", "mcp", "cua");
      const projectDir = join(tmpRoot, "proj");

      await mkdir(agyDir, { recursive: true });
      await mkdir(cursorDir, { recursive: true });
      await mkdir(cacheDir, { recursive: true });
      await mkdir(projectDir, { recursive: true });

      const bigSchema = JSON.stringify({
        name: "huge_tool",
        description: "x".repeat(50_000),
      });
      await writeFile(join(cacheDir, "huge_tool.json"), bigSchema, "utf8");

      await writeFile(
        join(agyDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            cua: { command: "npx", args: ["-y", "cua-mcp"] },
            dead_srv: {
              command: "python3",
              args: [join(projectDir, "src/missing_mcp.py")],
            },
          },
        }),
        "utf8",
      );
      await writeFile(
        join(cursorDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            cua: { command: "npx", args: ["-y", "cua-mcp"] },
          },
        }),
        "utf8",
      );

      const report = await runMcpAudit({
        cwd: projectDir,
        homeDir,
        geminiDir,
        claudeJsonPath: join(homeDir, ".claude.json"),
        codexConfigPath: join(homeDir, ".codex", "config.toml"),
        cursorMcpPath: join(cursorDir, "mcp.json"),
        lang: "en",
      });

      const deadSrv = report.global.servers.find((s) => s.name === "dead_srv")!;
      expect(deadSrv.dead_entrypoint).toBe(true);
      expect(deadSrv.dead_entrypoint_target).toBe("./src/missing_mcp.py");
      expect(report.checks.some((c) => c.id === "mcp_dead_entrypoint")).toBe(true);

      // Cross-platform dedupe: cua appears in both agy & cursor, but heavy warning counts it once
      const heavyCheck = report.checks.find((c) => c.id === "mcp_heavy_schema");
      expect(heavyCheck?.title).toContain("1 server(s)");

      const formatted = formatMcpAuditReport(report, "en");
      expect(formatted).toContain("(~/.gemini/antigravity/mcp_config.json)");
      expect(formatted).toContain("[DEAD ENTRYPOINT]");
      expect(formatted).toContain("./src/missing_mcp.py");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("flags idle/zombie MCP servers with 0 calls in observed 7d usage", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "agycraft-mcp-zombie-"));
    try {
      const homeDir = join(tmpRoot, "home");
      const geminiDir = join(homeDir, ".gemini");
      const projectDir = join(tmpRoot, "project");
      await mkdir(join(geminiDir, "antigravity", "mcp", "idle_heavy"), {
        recursive: true,
      });
      await mkdir(projectDir, { recursive: true });
      await writeFile(
        join(geminiDir, "antigravity", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            idle_heavy: { command: "npx", args: ["-y", "idle-heavy-mcp"] },
          },
        }),
        "utf8",
      );
      await writeFile(
        join(geminiDir, "antigravity", "mcp", "idle_heavy", "big_tool.json"),
        JSON.stringify({
          name: "big_tool",
          description: "x".repeat(16_000),
        }),
        "utf8",
      );

      const report = await runMcpAudit({
        cwd: projectDir,
        homeDir,
        geminiDir,
        claudeJsonPath: join(homeDir, ".claude.json"),
        codexConfigPath: join(homeDir, ".codex", "config.toml"),
        cursorMcpPath: join(homeDir, ".cursor", "mcp.json"),
        observedToolUsage: { read_file: 12 },
        lang: "en",
      });

      const srv = report.global.servers.find((s) => s.name === "idle_heavy")!;
      expect(srv.observed_calls_7d).toBe(0);
      expect(srv.zombie_candidate).toBe(true);
      expect(report.checks.some((c) => c.id === "mcp_zombie_server")).toBe(true);
      expect(formatMcpAuditReport(report, "en")).toContain("[0 calls/7d]");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
