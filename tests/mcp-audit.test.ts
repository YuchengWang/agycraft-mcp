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
});
