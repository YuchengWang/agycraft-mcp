import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  buildSafeTelemetryConfig,
  formatTelemetryManageResult,
  resolveTelemetryOutfile,
  resolveTelemetrySettingsPath,
  runTelemetryDisable,
  runTelemetryEnable,
  runTelemetryStatus,
} from "../src/cli/telemetry-manage.js";

describe("telemetry manage (enable / disable / status)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-telemetry-manage-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("resolves default ~/.gemini/settings.json and custom --settings override", () => {
    expect(resolveTelemetrySettingsPath({ homeDir: tempDir })).toBe(
      join(tempDir, ".gemini", "settings.json"),
    );
    expect(
      resolveTelemetrySettingsPath({
        homeDir: tempDir,
        settingsPath: join(tempDir, "custom-settings.json"),
      }),
    ).toBe(join(tempDir, "custom-settings.json"));
  });

  it("enable creates safe telemetry config, preserves all top-level fields, and enforces logPrompts=false", async () => {
    const settingsPath = join(tempDir, ".gemini", "settings.json");

    // Dry-run does not create file
    const dryRes = await runTelemetryEnable({ settingsPath, dryRun: true });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dry_run).toBe(true);
    expect(dryRes.status).toBe("enabled");
    expect(dryRes.log_prompts_safe).toBe(true);
    await expect(access(settingsPath)).rejects.toThrow();

    // Real enable writes formatted 2-space JSON with locked safe fields
    const enableRes = await runTelemetryEnable({ homeDir: tempDir });
    expect(enableRes.ok).toBe(true);
    expect(enableRes.status).toBe("enabled");
    expect(enableRes.enabled).toBe(true);
    expect(enableRes.safe).toBe(true);
    expect(enableRes.log_prompts_safe).toBe(true);
    expect(enableRes.path).toBe(settingsPath);

    const raw1 = await readFile(settingsPath, "utf8");
    expect(raw1.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw1)).toEqual({
      telemetry: buildSafeTelemetryConfig({ homeDir: tempDir }),
    });
    expect(isAbsolute(enableRes.outfile ?? "")).toBe(true);
    expect(enableRes.outfile?.startsWith("~")).toBe(false);

    // Idempotent second call -> unchanged
    const secondRes = await runTelemetryEnable({ settingsPath, homeDir: tempDir });
    expect(secondRes.ok).toBe(true);
    expect(secondRes.status).toBe("unchanged");

    // Existing unsafe telemetry + other top-level fields -> updated and other fields preserved
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: { agycraft: { command: "npx", args: ["-y", "agycraft-mcp"] } },
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }] },
          telemetry: {
            enabled: false,
            target: "gcp",
            otlpEndpoint: "https://unsafe.example.com",
            logPrompts: true,
            outfile: "/tmp/old.jsonl",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const updateRes = await runTelemetryEnable({ settingsPath });
    expect(updateRes.ok).toBe(true);
    expect(updateRes.status).toBe("updated");
    expect(updateRes.safe).toBe(true);
    expect(updateRes.log_prompts_safe).toBe(true);

    const updatedJson = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
    expect(updatedJson["theme"]).toBe("dark");
    expect(updatedJson["mcpServers"]).toEqual({
      agycraft: { command: "npx", args: ["-y", "agycraft-mcp"] },
    });
    expect(updatedJson["hooks"]).toEqual({
      Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }],
    });
    expect(updatedJson["telemetry"]).toEqual({
      enabled: true,
      target: "local",
      otlpEndpoint: "",
      logPrompts: false,
      outfile: join(homedir(), ".gemini", "telemetry_stats.jsonl"),
    });
    expect(resolveTelemetryOutfile("~/custom.jsonl", tempDir)).toBe(
      join(tempDir, "custom.jsonl"),
    );
  });

  it("disable safely removes telemetry while preserving other fields and handles missing/idempotent states", async () => {
    const missingPath = join(tempDir, "missing.json");
    const missingRes = await runTelemetryDisable({ settingsPath: missingPath });
    expect(missingRes.ok).toBe(true);
    expect(missingRes.exists).toBe(false);
    expect(missingRes.status).toBe("not_found");

    const settingsPath = join(tempDir, "settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          theme: "light",
          mcpServers: { demo: { command: "echo" } },
          telemetry: buildSafeTelemetryConfig(),
        },
        null,
        2,
      ),
      "utf8",
    );

    const dryDisable = await runTelemetryDisable({ settingsPath, dryRun: true });
    expect(dryDisable.ok).toBe(true);
    expect(dryDisable.status).toBe("disabled");
    expect(JSON.parse(await readFile(settingsPath, "utf8")).telemetry).toBeDefined();

    const realDisable = await runTelemetryDisable({ settingsPath });
    expect(realDisable.ok).toBe(true);
    expect(realDisable.status).toBe("disabled");
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({
      theme: "light",
      mcpServers: { demo: { command: "echo" } },
    });

    const secondDisable = await runTelemetryDisable({ settingsPath });
    expect(secondDisable.ok).toBe(true);
    expect(secondDisable.status).toBe("already_disabled");
  });

  it("status inspects active, unsafe logPrompts, inactive, not_found, and refuses invalid JSON", async () => {
    const missingPath = join(tempDir, "missing-status.json");
    const missingStatus = await runTelemetryStatus({ settingsPath: missingPath });
    expect(missingStatus.ok).toBe(true);
    expect(missingStatus.exists).toBe(false);
    expect(missingStatus.status).toBe("not_found");

    const settingsPath = join(tempDir, "status-settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({
        telemetry: {
          enabled: true,
          target: "local",
          otlpEndpoint: "",
          logPrompts: true,
          outfile: "~/.gemini/telemetry_stats.jsonl",
        },
      }),
      "utf8",
    );

    const unsafeStatus = await runTelemetryStatus({ settingsPath });
    expect(unsafeStatus.ok).toBe(true);
    expect(unsafeStatus.status).toBe("active");
    expect(unsafeStatus.enabled).toBe(true);
    expect(unsafeStatus.log_prompts_safe).toBe(false);
    expect(unsafeStatus.safe).toBe(false);
    expect(unsafeStatus.outfile).toBe("~/.gemini/telemetry_stats.jsonl");
    expect(formatTelemetryManageResult(unsafeStatus)).toContain("logPrompts===false: false");

    // Invalid JSON must never be overwritten
    const badJsonPath = join(tempDir, "bad.json");
    await writeFile(badJsonPath, "{ bad json", "utf8");
    const badEnable = await runTelemetryEnable({ settingsPath: badJsonPath });
    expect(badEnable.ok).toBe(false);
    expect(badEnable.status).toBe("error");
    expect(await readFile(badJsonPath, "utf8")).toBe("{ bad json");

    // Non-object root must be rejected
    const arrayJsonPath = join(tempDir, "array.json");
    await writeFile(arrayJsonPath, "[]", "utf8");
    const arrayEnable = await runTelemetryEnable({ settingsPath: arrayJsonPath });
    expect(arrayEnable.ok).toBe(false);
    expect(arrayEnable.status).toBe("error");
    expect(await readFile(arrayJsonPath, "utf8")).toBe("[]");
  });
});
