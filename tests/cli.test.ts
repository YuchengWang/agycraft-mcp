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
} from "../src/cli/preflight.js";
import { buildSetupInstructions } from "../src/cli/setup.js";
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
  });

  it("setup returns non-destructive opt-in instructions with logPrompts: false", () => {
    const text = buildSetupInstructions();
    expect(text).toContain("agycraft-mcp");
    expect(text).toContain("agy mcp add agycraft npx -y agycraft-mcp");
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
      "gemini mcp add --scope project --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp",
    );
    expect(text).toContain(
      "agy mcp add --env AGYCRAFT_CONFIG_DIR=./sandbox_repo/.agycraft agycraft npx -y agycraft-mcp",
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

  it("preflight resolves MODELCRAFT_STATUS_URL and MODELCRAFT_DATA_URL", () => {
    expect(
      resolvePreflightStatusUrl({
        env: { MODELCRAFT_STATUS_URL: "https://custom.local/status.json" },
      }),
    ).toBe("https://custom.local/status.json");
    expect(
      resolvePreflightStatusUrl({
        env: { MODELCRAFT_DATA_URL: "http://127.0.0.1:4321/data/v1/" },
      }),
    ).toBe("http://127.0.0.1:4321/data/v1/status.json");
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
});
