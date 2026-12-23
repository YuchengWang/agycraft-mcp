import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectTelemetryHealth } from "../src/analyzers/telemetry-health.js";
import { runDoctor } from "../src/cli/doctor.js";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agycraft-telemetry-health-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("inspectTelemetryHealth", () => {
  it("reports missing_hook and not_configured on a clean home dir", async () => {
    const home = await makeTempHome();
    const report = await inspectTelemetryHealth({ homeDir: home, env: {}, lang: "zh" });

    expect(report.agy_hook.status).toBe("missing_hook");
    expect(report.gemini_otel.status).toBe("not_configured");
    expect(report.checks.map((c) => c.id)).toEqual([
      "telemetry_agy_hook",
      "telemetry_gemini_otel",
    ]);
  });

  it("detects hook enabled with 24h records missing token/model fields", async () => {
    const home = await makeTempHome();
    const nowMs = Date.parse("2026-12-23T04:00:00Z");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        hooks: {
          PostInvocation: [
            {
              hooks: [{ command: "agycraft-mcp record" }],
            },
          ],
        },
      }),
      "utf8",
    );
    const usageDir = join(home, ".config", "agycraft");
    await mkdir(usageDir, { recursive: true });
    await writeFile(
      join(usageDir, "usage.jsonl"),
      `${JSON.stringify({
        ts: "2026-12-23T03:00:00Z",
        product: "agy",
        model: "unknown",
        input_tokens: 0,
        output_tokens: 0,
      })}\n`,
      "utf8",
    );

    const report = await inspectTelemetryHealth({ homeDir: home, env: {}, nowMs, lang: "zh" });
    expect(report.agy_hook.status).toBe("missing_token_fields");
    expect(report.agy_hook.recent_records_24h).toBe(1);
    expect(report.agy_hook.recent_with_tokens_24h).toBe(0);
    expect(report.checks.find((c) => c.id === "telemetry_agy_hook")?.severity).toBe("warn");
  });

  it("reports healthy when hook and OTel have safe config and recent token records", async () => {
    const home = await makeTempHome();
    const nowMs = Date.parse("2026-12-23T04:00:00Z");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        hooks: {
          PostInvocation: [{ hooks: [{ command: "agycraft-mcp record" }] }],
        },
      }),
      "utf8",
    );
    const otelOutfile = join(home, ".gemini", "telemetry_stats.jsonl");
    await writeFile(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({
        telemetry: {
          enabled: true,
          target: "local",
          otlpEndpoint: "",
          logPrompts: false,
          outfile: otelOutfile,
        },
      }),
      "utf8",
    );
    await writeFile(
      otelOutfile,
      `${JSON.stringify({
        timestamp: "2026-12-23T03:30:00Z",
        attributes: {
          "gen_ai.request.model": "gemini-2.5-pro",
          "gen_ai.usage.input_tokens": 1200,
          "gen_ai.usage.output_tokens": 300,
        },
      })}\n`,
      "utf8",
    );
    const usageDir = join(home, ".config", "agycraft");
    await mkdir(usageDir, { recursive: true });
    await writeFile(
      join(usageDir, "usage.jsonl"),
      `${JSON.stringify({
        ts: "2026-12-23T03:00:00Z",
        product: "agy",
        model: "gemini-2.5-pro",
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
      })}\n`,
      "utf8",
    );

    const report = await inspectTelemetryHealth({ homeDir: home, env: {}, nowMs, lang: "en" });
    expect(report.agy_hook.status).toBe("healthy");
    expect(report.gemini_otel.status).toBe("healthy");
    expect(report.checks.every((c) => c.severity === "ok")).toBe(true);
  });

  it("warns when Gemini CLI OTel has logPrompts enabled", async () => {
    const home = await makeTempHome();
    await mkdir(join(home, ".gemini"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({
        telemetry: {
          enabled: true,
          target: "local",
          otlpEndpoint: "",
          logPrompts: true,
        },
      }),
      "utf8",
    );

    const report = await inspectTelemetryHealth({ homeDir: home, env: {}, lang: "zh" });
    expect(report.gemini_otel.status).toBe("unsafe");
    expect(report.checks.find((c) => c.id === "telemetry_gemini_otel")?.severity).toBe("warn");
  });

  it("is wired into runDoctor", async () => {
    const home = await makeTempHome();
    const doc = await runDoctor({
      cwd: home,
      homeDir: home,
      env: {},
      skipBinaryChecks: true,
      lang: "zh",
    });
    expect(doc.telemetry_health).toBeDefined();
    expect(doc.checks.some((c) => c.id === "telemetry_agy_hook")).toBe(true);
    expect(doc.checks.some((c) => c.id === "telemetry_gemini_otel")).toBe(true);
  });

  it("recognizes named AGY hooks.json group format", async () => {
    const home = await makeTempHome();
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        "agycraft-usage": {
          PostInvocation: [
            {
              type: "command",
              command: "node /opt/agycraft-mcp/dist/index.js record",
            },
          ],
        },
      }),
      "utf8",
    );

    const report = await inspectTelemetryHealth({ homeDir: home, env: {}, lang: "zh" });
    expect(report.agy_hook.agy_hook_enabled).toBe(true);
    expect(report.agy_hook.status).toBe("no_records");
  });

  it("parses Gemini CLI 0.43+ multi-line pretty-printed JSON objects in OTel outfile", async () => {
    const home = await makeTempHome();
    const nowMs = Date.parse("2026-12-23T05:00:00Z");
    const otelOutfile = join(home, ".gemini", "telemetry_stats.jsonl");
    await mkdir(join(home, ".gemini"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({
        telemetry: {
          enabled: true,
          target: "local",
          otlpEndpoint: "",
          logPrompts: false,
          outfile: otelOutfile,
        },
      }),
      "utf8",
    );
    await writeFile(
      otelOutfile,
      `${JSON.stringify(
        {
          hrTime: [1798000480, 101000000],
          attributes: {
            "event.name": "gemini_cli.onboarding.start",
            "event.timestamp": "2026-12-23T04:34:40.100Z",
          },
        },
        null,
        2,
      )}\n${JSON.stringify(
        {
          hrTime: [1798000485, 0],
          attributes: {
            "event.name": "gemini_cli.api_response",
            "event.timestamp": "2026-12-23T04:34:45.000Z",
            "gen_ai.request.model": "gemini-2.5-pro",
            "gen_ai.usage.input_tokens": 800,
            "gen_ai.usage.output_tokens": 120,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const report = await inspectTelemetryHealth({ homeDir: home, env: {}, nowMs, lang: "zh" });
    expect(report.gemini_otel.status).toBe("healthy");
    expect(report.gemini_otel.total_records).toBe(2);
    expect(report.gemini_otel.recent_records_24h).toBe(2);
    expect(report.gemini_otel.recent_with_tokens_24h).toBe(1);
    expect(report.gemini_otel.latest_ts).toBe("2026-12-23T04:34:45.000Z");
  });
});
