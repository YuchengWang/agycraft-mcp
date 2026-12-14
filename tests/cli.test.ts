import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runDoctor,
  formatDoctorReport,
  runDoctorCost,
  formatDoctorCostReport,
} from "../src/cli/doctor.js";
import { main as cliMain } from "../src/index.js";
import {
  runPreflight,
  formatPreflightReport,
  resolvePreflightStatusUrl,
  resolvePreflightStatusUrls,
} from "../src/cli/preflight.js";
import { buildSetupInstructions } from "../src/cli/setup.js";
import { DEFAULT_DATA_URLS } from "../src/remote/snapshot-client.js";
import { clearLocalData } from "../src/cli/clear-local-data.js";
import { getPackageVersion, getSnapshotsDir } from "../src/paths.js";
import { computeModelsFingerprint } from "../src/storage/rollups.js";

describe("CLI commands (doctor, setup, clear-local-data)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-cli-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("doctor detects url vs httpUrl mismatch, dual auth env, proxy without CA, missing .geminiignore, and rule bloat", async () => {
    const mcpPath = join(tempDir, "mcp_config.json");
    await writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          badTransport: {
            url: "https://example.com/mcp",
          },
          conflictTransport: {
            url: "https://example.com/sse",
            httpUrl: "https://example.com/mcp",
          },
        },
      }),
      "utf8",
    );

    // Create a large GEMINI.md (>12KB -> >3000 estimated tokens)
    await writeFile(join(tempDir, "GEMINI.md"), "a".repeat(14_000), "utf8");

    const report = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      mcpConfigPaths: [mcpPath],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      env: {
        GEMINI_API_KEY: "dummy-set",
        GOOGLE_CLOUD_PROJECT: "my-project",
        HTTPS_PROXY: "http://proxy.local:8080",
      },
    });

    const ids = report.checks.map((c) => c.id);
    expect(ids).toContain("mcp_url_mismatch_badTransport");
    expect(ids).toContain("mcp_transport_conflict_conflictTransport");
    expect(ids).toContain("auth_env_dual_set");
    expect(ids).toContain("proxy_without_ca_certs");
    expect(ids).toContain("geminiignore_check");
    expect(ids).toContain("global_rules_bloat");

    const output = formatDoctorReport(report);
    expect(output).toContain("Git Safety Guardrail");
    expect(output).toContain(".geminiignore");
    expect(output).toContain("https://github.com/YuchengWang/agycraft-mcp");
  });

  it("setup returns non-destructive opt-in instructions with logPrompts: false", () => {
    const text = buildSetupInstructions();
    expect(text).toContain("agycraft-mcp");
    expect(text).toContain("agy mcp add agycraft npx -y agycraft-mcp@latest");
    expect(text).toContain("~/.gemini/config/hooks.json");
    expect(text).toContain('"PostInvocation"');
    expect(text).toContain('"logPrompts": false');
    expect(text).toContain("No files have been modified automatically");
  });

  it("clear-local-data safely removes usage.jsonl, salt, cache directory, and rollups directory", async () => {
    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");
    const cacheDir = join(tempDir, "cache");
    const rollupsDir = join(tempDir, "rollups");
    await mkdir(join(rollupsDir, "hourly"), { recursive: true });
    await writeFile(usageLogPath, "{}\n", "utf8");
    await writeFile(saltPath, "1234567890abcdef", "utf8");
    await writeFile(join(rollupsDir, "watermarks.json"), "{}", "utf8");
    await writeFile(join(rollupsDir, "hourly", "2026-12.json"), "{}", "utf8");

    const res = await clearLocalData({ usageLogPath, saltPath, cacheDir, rollupsDir });
    expect(res.removed).toContain(rollupsDir);

    await expect(access(usageLogPath)).rejects.toThrow();
    await expect(access(saltPath)).rejects.toThrow();
    await expect(access(rollupsDir)).rejects.toThrow();
  });

  it("setup includes AGYCRAFT_CONFIG_DIR, CLI one-liners, and top-level proceed-in-sandbox isolation snippet", () => {
    const text = buildSetupInstructions();
    expect(text).toContain("AGYCRAFT_CONFIG_DIR");
    expect(text).toContain(
      "gemini mcp add --scope project --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp@latest",
    );
    expect(text).toContain(
      "agy mcp add --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp@latest",
    );
    expect(text).toContain("proceed-in-sandbox");
    expect(text).toContain("top-level settings.json");

    const sandboxJsonMatch = text.match(
      /Example sandboxed settings\.json \/ mcp_config\.json:\n(\{[\s\S]*?\n\})/,
    );
    expect(sandboxJsonMatch).not.toBeNull();
    const parsed = JSON.parse(sandboxJsonMatch![1]);
    expect(parsed.toolPermission).toBe("proceed-in-sandbox");
    expect(parsed.mcpServers.agycraft.env.AGYCRAFT_CONFIG_DIR).toBe(
      "./sandbox_repo/.agycraft",
    );
    expect(parsed.mcpServers.agycraft.toolPermission).toBeUndefined();
  });

  it("preflight resolves MODELCRAFT_STATUS_URL, AGYCRAFT_DATA_URL, MODELCRAFT_DATA_URL, and multi-source defaults", () => {
    expect(
      resolvePreflightStatusUrl({
        env: { MODELCRAFT_STATUS_URL: "https://custom.local/status.json" },
      }),
    ).toBe("https://custom.local/status.json");
    expect(
      resolvePreflightStatusUrl({
        env: { AGYCRAFT_DATA_URL: "http://127.0.0.1:4321/data/v1/" },
      }),
    ).toBe("http://127.0.0.1:4321/data/v1/status.json");
    expect(
      resolvePreflightStatusUrl({
        env: { MODELCRAFT_DATA_URL: "http://127.0.0.1:4321/data/v1/" },
      }),
    ).toBe("http://127.0.0.1:4321/data/v1/status.json");
    expect(resolvePreflightStatusUrls({ env: {} })).toEqual(
      DEFAULT_DATA_URLS.map((u) => `${u}/status.json`),
    );
  });

  it("preflight returns exit_code 0 when operational and exit_code 1 on incidents, 429/503, degraded surface, or fetch failure", async () => {
    const okFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0.0",
          generated_at: "2026-12-01T00:00:00Z",
          overall_status: "operational",
          surfaces: [{ id: "gemini-cli", provider: "google", name: "Gemini CLI", status: "operational", summary: "ok", source_url: "https://example.com", trust_level: "official", updated_at: "2026-12-01T00:00:00Z" }],
          active_incidents: [],
          latest_versions: {},
          sources_checked: [{ id: "cloud-status", http_status: 200, ok: true, error: null }],
        }),
        { status: 200 },
      );

    const passRes = await runPreflight({ fetchFn: okFetch });
    expect(passRes.ok).toBe(true);
    expect(passRes.exit_code).toBe(0);
    expect(formatPreflightReport(passRes)).toContain("[PASS]");

    const degradedFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: "1.0.0",
          generated_at: "2026-12-01T00:00:00Z",
          overall_status: "degraded",
          surfaces: [{ id: "gemini-api", provider: "google", name: "Gemini API", status: "degraded", summary: "503", source_url: "https://example.com", trust_level: "official", updated_at: "2026-12-01T00:00:00Z" }],
          active_incidents: [{ title: "Elevated 503 errors", status: "investigating" }],
          latest_versions: {},
          sources_checked: [{ id: "gemini-api", http_status: 429, ok: false, error: "429 Too Many Requests" }],
        }),
        { status: 200 },
      );

    const failRes = await runPreflight({ fetchFn: degradedFetch });
    expect(failRes.ok).toBe(false);
    expect(failRes.exit_code).toBe(1);
    expect(failRes.degraded_surfaces).toHaveLength(1);
    expect(failRes.flagged_sources).toHaveLength(1);
    expect(formatPreflightReport(failRes)).toContain("[FAIL]");

    const errFetch: typeof fetch = async () => {
      throw new Error("network timeout");
    };
    const errRes = await runPreflight({ fetchFn: errFetch });
    expect(errRes.ok).toBe(false);
    expect(errRes.exit_code).toBe(1);
    expect(errRes.error).toContain("network timeout");

    // Multi-source fallback in preflight
    const seenUrls: string[] = [];
    const fallbackFetch: typeof fetch = async (input) => {
      const u = String(input);
      seenUrls.push(u);
      if (u.startsWith(DEFAULT_DATA_URLS[0])) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return okFetch(input);
    };
    const fallbackRes = await runPreflight({ fetchFn: fallbackFetch, env: {} });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.url).toBe(`${DEFAULT_DATA_URLS[1]}/status.json`);
    expect(seenUrls).toEqual([
      `${DEFAULT_DATA_URLS[0]}/status.json`,
      `${DEFAULT_DATA_URLS[1]}/status.json`,
    ]);
  });

  it("doctor emits non-intrusive info update check when cached status.json has newer agycraft_mcp version", async () => {
    const report = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      env: {},
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      pkgVersion: "0.2.5",
      statusSnapshot: {
        schema_version: "1.0.0",
        generated_at: "2026-12-05T00:00:00Z",
        overall_status: "operational",
        surfaces: [],
        active_incidents: [],
        latest_versions: { agycraft_mcp: "0.2.6" },
        sources_checked: [],
      },
    });
    const updateCheck = report.checks.find((c) => c.id === "agycraft_mcp_update");
    expect(updateCheck?.severity).toBe("info");
    expect(updateCheck?.title).toContain("0.2.5 -> 0.2.6");
    expect(updateCheck?.fix_hint).toContain("npx -y agycraft-mcp@latest");
  });

  it("doctor reports cold cost_summary info and hot grouped costs, deprecated model warn, and 429 preflight hint", async () => {
    const rollupsDir = join(tempDir, "rollups");
    const hourlyDir = join(rollupsDir, "hourly");
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    // 1. Cold state (no rollups cache) -> info check without scanning brainDir
    const coldReport = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      env: {},
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      rollupsDir,
      nowMs,
    });
    const coldCostCheck = coldReport.checks.find((c) => c.id === "cost_summary");
    expect(coldCostCheck?.severity).toBe("info");

    // 2. Warm hourly cache with google_oauth + gcp_adc + deprecated model + 429
    await mkdir(hourlyDir, { recursive: true });
    await writeFile(
      join(hourlyDir, "2026-12.json"),
      JSON.stringify({
        v: 2,
        month: "2026-12",
        updated_at: "2026-12-01T11:30:00.000Z",
        buckets: {
          "2026-12-01T11:00:00Z": [
            {
              product: "agy",
              project_hash: null,
              auth_mode: "google_oauth",
              model: "gemini-4-hydrogen",
              session_hashes: ["hash_secret_1"],
              requests: 2,
              uncached_input_tokens: 100000,
              cache_read_tokens: 0,
              input_tokens: 100000,
              output_tokens: 10000,
              thinking_tokens: 0,
              total_tokens: 110000,
              error_count: 0,
              rate_limit_429_count: 0,
              below_kv_cache_threshold_requests: 0,
              estimated_total_usd: 0.08,
              estimated_cache_savings_usd: 0,
            },
            {
              product: "gemini-cli",
              project_hash: null,
              auth_mode: "gcp_adc",
              model: "gemini-3.8-flash",
              session_hashes: ["hash_secret_2"],
              requests: 1,
              uncached_input_tokens: 50000,
              cache_read_tokens: 0,
              input_tokens: 50000,
              output_tokens: 5000,
              thinking_tokens: 0,
              total_tokens: 55000,
              error_count: 1,
              rate_limit_429_count: 1,
              below_kv_cache_threshold_requests: 0,
              estimated_total_usd: 0.11,
              estimated_cache_savings_usd: 0,
            },
          ],
        },
      }),
      "utf8",
    );

    const bundledModels = JSON.parse(
      await readFile(join(getSnapshotsDir(), "models.json"), "utf8"),
    ) as Parameters<typeof computeModelsFingerprint>[0];
    const modelsFp = computeModelsFingerprint(bundledModels);
    const pkgVer = getPackageVersion();
    await writeFile(
      join(rollupsDir, "watermarks.json"),
      JSON.stringify({
        v: 2,
        fingerprint: `${pkgVer}:${modelsFp}:testsalt1234`,
        pkg_version: pkgVer,
        models_fingerprint: modelsFp,
        salt_fingerprint: "testsalt1234",
        sources: {},
      }),
      "utf8",
    );

    const hotReport = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      env: {},
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      rollupsDir,
      nowMs,
    });
    const hotCostCheck = hotReport.checks.find((c) => c.id === "cost_summary");
    expect(hotCostCheck?.severity).toBe("warn");
    expect(hotCostCheck?.detail).toContain("Shadow Cost (Shared Quota Pressure)");
    expect(hotCostCheck?.detail).toContain("Estimated GCP / API Spend");
    expect(hotCostCheck?.fix_hint).toContain("npx agycraft-mcp preflight");

    const depCheck = hotReport.checks.find((c) => c.id === "deprecated_model_in_use");
    expect(depCheck?.severity).toBe("warn");
    expect(depCheck?.detail).toContain("gemini-3.8-flash");
    expect(depCheck?.fix_hint).toContain("gemini-4-hydrogen");

    // Privacy check: never exposes session_hash or tempDir paths in cost checks
    expect(JSON.stringify(hotCostCheck)).not.toContain("hash_secret_1");
    expect(JSON.stringify(hotCostCheck)).not.toContain(tempDir);
  });

  it("runDoctorCost returns readonly Canonical Model x Auth Mode breakdown without PII or hashes", async () => {
    const usageLogPath = join(tempDir, "usage.jsonl");
    const rollupsDir = join(tempDir, "rollups");
    const saltPath = join(tempDir, ".salt");
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-01T10:00:00.000Z",
          provider: "antigravity",
          product: "agy",
          session_id: "raw-session-secret",
          workspace_dir: "/tmp/secret-workspace-path",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 100_000,
          output_tokens: 10_000,
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T11:00:00.000Z",
          provider: "anthropic",
          product: "agy",
          session_id: "raw-session-secret-2",
          model: "claude-sonnet-4-5@20250929",
          input_tokens: 50_000,
          output_tokens: 5_000,
          auth_mode: "gcp_adc",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const costReport = await runDoctorCost({
      window: "5h",
      homeDir: tempDir,
      env: {},
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
      brainDir: null,
      historyPath: null,
      cliLogDir: null,
      saltPath,
      nowMs,
    });

    expect(costReport.window).toBe("5h");
    expect(costReport.total_requests).toBe(2);
    expect(costReport.auth_groups).toHaveLength(2);
    expect(costReport.by_model_auth.some((r) => r.model === "gemini-4-hydrogen")).toBe(true);
    expect(costReport.by_model_auth.some((r) => r.model === "claude-sonnet-4-5")).toBe(true);

    const formatted = formatDoctorCostReport(costReport);
    expect(formatted).toContain("Shadow Cost (Shared Quota Pressure)");
    expect(formatted).toContain("Estimated GCP / API Spend");
    expect(formatted).toContain("agycraft-mcp Snapshot (5h, 100% local)");
    expect(formatted).toContain("npx -y agycraft-mcp@latest doctor --cost --window 24h");
    expect(formatted).toContain("https://github.com/YuchengWang/agycraft-mcp");

    const serialized = JSON.stringify(costReport) + formatted;
    expect(serialized).not.toContain("session_hash");
    expect(serialized).not.toContain("project_hash");
    expect(serialized).not.toContain("/tmp/secret-workspace-path");
    expect(serialized).not.toContain(tempDir);

    // Invalid --window flag exits with code 1
    const prevExit = process.exitCode;
    const origErr = console.error;
    console.error = () => {};
    try {
      await cliMain(["doctor", "--cost", "--window", "99d"]);
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = origErr;
      process.exitCode = prevExit;
    }
  });

  it("doctor audits latest session redundant tool calls and high context watermarks (or degrades to info when absent)", async () => {
    const coldReport = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      brainDir: null,
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      rollupsDir: join(tempDir, "missing-rollups"),
    });
    const coldRedundant = coldReport.checks.find(
      (c) => c.id === "session_redundant_tool_calls",
    );
    const coldWatermark = coldReport.checks.find(
      (c) => c.id === "session_context_watermark",
    );
    expect(coldRedundant?.severity).toBe("info");
    expect(coldWatermark?.severity).toBe("info");

    // Create a brain session with redundant read_file calls and 180K context
    const brainDir = join(tempDir, "brain");
    const logsDir = join(brainDir, "sess-doctor-1", ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const transcriptLines = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: nowIso }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/a.ts", StartLine: 1 } }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/a.ts", StartLine: 2 } }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/a.ts", StartLine: 3 } }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/a.ts", StartLine: 4 } }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/a.ts", StartLine: 5 } }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/a.ts", StartLine: 6 } }),
      JSON.stringify({
        step_index: 35,
        type: "PLANNER_RESPONSE",
        input_tokens: 6_000,
        cache_read_tokens: 174_000,
        created_at: nowIso,
      }),
    ];
    await writeFile(join(logsDir, "transcript.jsonl"), transcriptLines.join("\n"), "utf8");

    const hotReport = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      brainDir,
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      rollupsDir: join(tempDir, "missing-rollups"),
    });
    const hotRedundant = hotReport.checks.find(
      (c) => c.id === "session_redundant_tool_calls",
    );
    const hotWatermark = hotReport.checks.find(
      (c) => c.id === "session_context_watermark",
    );
    expect(hotRedundant?.severity).toBe("warn");
    expect(hotWatermark?.severity).toBe("warn");
  });

  it("supports main(['ignore', ...]) CLI subcommands and rejects invalid arguments", async () => {
    const logs: string[] = [];
    const errs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const prevExit = process.exitCode;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    console.error = (msg?: unknown) => {
      errs.push(String(msg ?? ""));
    };

    try {
      await cliMain(["ignore", "--help"]);
      expect(logs.at(-1)).toContain("agycraft-mcp ignore");

      await cliMain(["ignore", "init", "--dir", tempDir, "--dry-run", "--json"]);
      expect(process.exitCode).toBe(0);
      const dryOut = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        status: string;
        dry_run: boolean;
        added_rules: string[];
      };
      expect(dryOut.ok).toBe(true);
      expect(dryOut.status).toBe("created");
      expect(dryOut.dry_run).toBe(true);
      expect(dryOut.added_rules.length).toBeGreaterThan(0);
      await expect(access(join(tempDir, ".geminiignore"))).rejects.toThrow();

      await cliMain(["ignore", "init", `--dir=${tempDir}`, "--json"]);
      expect(process.exitCode).toBe(0);
      const createOut = JSON.parse(logs.at(-1) ?? "{}") as { ok: boolean; status: string };
      expect(createOut.ok).toBe(true);
      expect(createOut.status).toBe("created");

      await cliMain(["ignore", "unknown"]);
      expect(process.exitCode).toBe(1);

      await cliMain(["ignore", "init", "--dir"]);
      expect(process.exitCode).toBe(1);

      await cliMain(["ignore", "init", "--bad-flag"]);
      expect(process.exitCode).toBe(1);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = prevExit;
    }
  });

  it("supports main(['telemetry', ...]) CLI subcommands and rejects invalid arguments", async () => {
    const settingsPath = join(tempDir, "telemetry-settings.json");
    await writeFile(settingsPath, JSON.stringify({ theme: "dark" }), "utf8");

    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const prevExit = process.exitCode;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    console.error = () => {};

    try {
      await cliMain(["telemetry", "--help"]);
      expect(logs.at(-1)).toContain("agycraft-mcp telemetry");

      await cliMain(["telemetry", "enable", "--settings", settingsPath, "--dry-run", "--json"]);
      expect(process.exitCode).toBe(0);
      const dryOut = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        dry_run: boolean;
        log_prompts_safe: boolean;
      };
      expect(dryOut.ok).toBe(true);
      expect(dryOut.dry_run).toBe(true);
      expect(dryOut.log_prompts_safe).toBe(true);

      await cliMain(["telemetry", "enable", `--settings=${settingsPath}`, "--json"]);
      expect(process.exitCode).toBe(0);
      const enableOut = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        status: string;
        telemetry: { logPrompts: boolean; target: string; otlpEndpoint: string };
      };
      expect(enableOut.ok).toBe(true);
      expect(enableOut.status).toBe("enabled");
      expect(enableOut.telemetry.logPrompts).toBe(false);
      expect(enableOut.telemetry.target).toBe("local");
      expect(enableOut.telemetry.otlpEndpoint).toBe("");

      await cliMain(["telemetry", "status", "--settings", settingsPath, "--json"]);
      expect(process.exitCode).toBe(0);
      const statusOut = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        enabled: boolean;
        safe: boolean;
      };
      expect(statusOut.ok).toBe(true);
      expect(statusOut.enabled).toBe(true);
      expect(statusOut.safe).toBe(true);

      await cliMain(["telemetry", "disable", "--settings", settingsPath, "--json"]);
      expect(process.exitCode).toBe(0);
      const disableOut = JSON.parse(logs.at(-1) ?? "{}") as { ok: boolean; status: string };
      expect(disableOut.ok).toBe(true);
      expect(disableOut.status).toBe("disabled");

      const persisted = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
      expect(persisted).toEqual({ theme: "dark" });

      await cliMain(["telemetry", "unknown"]);
      expect(process.exitCode).toBe(1);

      await cliMain(["telemetry", "status", "--settings"]);
      expect(process.exitCode).toBe(1);

      await cliMain(["telemetry", "enable", "--bad-flag"]);
      expect(process.exitCode).toBe(1);

      const brokenPath = join(tempDir, "broken-settings.json");
      await writeFile(brokenPath, "{invalid-json", "utf8");
      await cliMain(["telemetry", "status", "--settings", brokenPath, "--json"]);
      expect(process.exitCode).toBe(1);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = prevExit;
    }
  });

  it("supports main(['hook', ..., '--kind', 'record']) CLI integration and rejects invalid --kind", async () => {
    const hooksPath = join(tempDir, "hooks.json");
    await writeFile(
      hooksPath,
      JSON.stringify({ statusLine: { type: "command", command: "echo keep" } }),
      "utf8",
    );

    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const prevExit = process.exitCode;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    console.error = () => {};

    try {
      await cliMain([
        "hook",
        "enable",
        "--kind",
        "record",
        "--settings",
        hooksPath,
        "--command",
        "npx -y agycraft-mcp record",
        "--dry-run",
        "--json",
      ]);
      expect(process.exitCode).toBe(0);
      const dryOut = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        kind: string;
        dry_run: boolean;
      };
      expect(dryOut.ok).toBe(true);
      expect(dryOut.kind).toBe("record");
      expect(dryOut.dry_run).toBe(true);

      await cliMain([
        "hook",
        "enable",
        "--kind=record",
        "--settings",
        hooksPath,
        "--command",
        "npx -y agycraft-mcp record",
        "--json",
      ]);
      expect(process.exitCode).toBe(0);

      await cliMain(["hook", "status", "--kind", "record", "--settings", hooksPath, "--json"]);
      expect(process.exitCode).toBe(0);
      const statusOut = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        kind: string;
        targets: Array<{ enabled: boolean }>;
      };
      expect(statusOut.ok).toBe(true);
      expect(statusOut.kind).toBe("record");
      expect(statusOut.targets[0]?.enabled).toBe(true);

      await cliMain(["hook", "disable", "--kind=record", "--settings", hooksPath, "--json"]);
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual({
        statusLine: { type: "command", command: "echo keep" },
      });

      await cliMain(["hook", "status", "--kind", "invalid"]);
      expect(process.exitCode).toBe(1);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = prevExit;
    }
  });
});
