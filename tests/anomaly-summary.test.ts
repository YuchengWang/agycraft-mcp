import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectAnomalySummary,
  formatAnomalySummaryLines,
} from "../src/analyzers/anomaly-summary.js";
import { formatDoctorReport, runDoctor } from "../src/cli/doctor.js";
import {
  formatTraceSummaryReport,
  type TraceSummaryReport,
} from "../src/cli/trace-summary.js";
import type { AnomalyMarker } from "../src/utils/anomaly-bridge.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "agycraft-anomaly-summary-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBaseTraceReport(): TraceSummaryReport {
  const emptyDay = {
    date: "2026-12-22",
    usage_requests: 10,
    total_input_tokens: 100_000,
    avg_input_tokens: 10_000,
    cache_hit_rate_pct: 65,
    long_sessions_150k: 0,
    subagents_150k: 0,
    subagents_200k: 0,
    agy_fast_events: 0,
    agy_fast_blocks: 0,
    agy_fast_warns: 0,
    agy_fast_saved_bytes: 0,
    agy_fast_rules: {},
    agycraft_hook_checks: 0,
    agycraft_advices_notified: 0,
    agycraft_advices_adopted: 0,
    agycraft_adoption_rate_pct: 0,
    avg_turns_to_adopt: null,
    agycraft_hook_guards: 0,
    subagent_guard_blocks: 0,
    compaction_events: 0,
    compaction_saved_tokens: 0,
    compaction_avg_drop_pct: null,
    compaction_post_cache_hit_pct: null,
    compaction_re_bloat_count: 0,
    est_http_upload_mb: 1.2,
    est_http_download_mb: 0.3,
  };
  return {
    date: "2026-12-22",
    baseline: "2026-12-21",
    current: emptyDay,
    baseline_summary: { ...emptyDay, date: "2026-12-21" },
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (d) => {
      await chmod(d, 0o755).catch(() => {});
      await rm(d, { recursive: true, force: true });
    }),
  );
});

describe("anomaly-summary", () => {
  it("handles non-existent and empty stateDir gracefully without errors", async () => {
    const missingDir = path.join(os.tmpdir(), `agycraft-missing-${Date.now()}`);
    const fakeHome = await makeTempDir("agycraft-home-");

    const missingSummary = await collectAnomalySummary({
      stateDir: missingDir,
      homeDir: fakeHome,
      env: {},
      nowMs: 100_000,
      locale: "en",
    });

    expect(missingSummary.state_dir_exists).toBe(false);
    expect(missingSummary.total_markers).toBe(0);
    expect(missingSummary.active_count).toBe(0);
    expect(missingSummary.expired_count).toBe(0);
    expect(missingSummary.skipped_invalid).toBe(0);
    expect(missingSummary.state_dir_label).toBe("<custom-state-dir>");
    expect(missingSummary.agy_fast_bridge.detected).toBe(false);
    expect(missingSummary.agy_fast_bridge.status).toBe("not_installed");

    const emptyDir = await makeTempDir("agycraft-empty-state-");
    const emptySummary = await collectAnomalySummary({
      stateDir: emptyDir,
      homeDir: fakeHome,
      env: {},
      nowMs: 100_000,
      locale: "zh",
    });
    expect(emptySummary.state_dir_exists).toBe(true);
    expect(emptySummary.total_markers).toBe(0);
    expect(emptySummary.agy_fast_bridge.status).toBe("not_installed");
  });

  it("aggregates active/expired markers by kind, skips corrupted files, and redacts paths", async () => {
    const stateDir = await makeTempDir("agycraft-state-");
    const fakeHome = await makeTempDir("agycraft-home-");
    const nowMs = 50_000;

    const markers: Array<[string, AnomalyMarker]> = [
      [
        "secret-session-aaa111.anomaly.json",
        {
          v: 1,
          kind: "ttft_spike",
          reason: "slow",
          consecutive: 3,
          ttft_ms: 42_000,
          detected_at: 49_000,
          expires_at: 60_000, // active
        },
      ],
      [
        "secret-session-bbb222.anomaly.json",
        {
          v: 1,
          kind: "ttft_spike",
          reason: "slow old",
          consecutive: 5,
          ttft_ms: 55_000,
          detected_at: 20_000,
          expires_at: 50_000, // expired (<= nowMs)
        },
      ],
      [
        "secret-session-ccc333.anomaly.json",
        {
          v: 1,
          kind: "cache_collapse",
          reason: "low hit",
          consecutive: 2,
          cache_hit_pct: 12.5,
          detected_at: 48_000,
          expires_at: 70_000, // active
        },
      ],
      [
        "secret-session-ddd444.anomaly.json",
        {
          v: 1,
          kind: "cache_collapse",
          reason: "very low hit",
          consecutive: 4,
          cache_hit_pct: 8.2,
          detected_at: 10_000,
          expires_at: 30_000, // expired
        },
      ],
      [
        "secret-session-eee555.anomaly.json",
        {
          v: 1,
          kind: "rate_limit_429",
          reason: "429",
          consecutive: 1,
          error_code: "429",
          detected_at: 49_500,
          expires_at: 80_000, // active
        },
      ],
    ];

    for (const [name, marker] of markers) {
      await writeFile(path.join(stateDir, name), JSON.stringify(marker), "utf8");
    }
    // Corrupted JSON & invalid schema files
    await writeFile(path.join(stateDir, "corrupt-1.anomaly.json"), "{not-json", "utf8");
    await writeFile(
      path.join(stateDir, "corrupt-2.anomaly.json"),
      JSON.stringify({ kind: "unknown_kind", detected_at: 1, expires_at: 2, consecutive: 1 }),
      "utf8",
    );
    // Unrelated telemetry file should be ignored
    await writeFile(
      path.join(stateDir, "secret-session-aaa111.telemetry.json"),
      JSON.stringify({ ttftStreak: 3 }),
      "utf8",
    );

    const summary = await collectAnomalySummary({
      env: { AGY_FAST_STATE_DIR: stateDir },
      homeDir: fakeHome,
      nowMs,
      locale: "zh",
    });

    expect(summary.state_dir_label).toBe("$AGY_FAST_STATE_DIR");
    expect(summary.state_dir_override).toBe(true);
    expect(summary.total_markers).toBe(5);
    expect(summary.active_count).toBe(3);
    expect(summary.expired_count).toBe(2);
    expect(summary.skipped_invalid).toBe(2);
    expect(summary.latest_detected_at).toBe(49_500);

    expect(summary.by_kind.ttft_spike).toMatchObject({
      total: 2,
      active: 1,
      expired: 1,
      max_consecutive: 5,
      max_ttft_ms: 55_000,
      latest_detected_at: 49_000,
    });
    expect(summary.by_kind.cache_collapse).toMatchObject({
      total: 2,
      active: 1,
      expired: 1,
      max_consecutive: 4,
      min_cache_hit_pct: 8.2,
      latest_detected_at: 48_000,
    });
    expect(summary.by_kind.rate_limit_429).toMatchObject({
      total: 1,
      active: 1,
      expired: 0,
      max_consecutive: 1,
      latest_detected_at: 49_500,
    });

    // Privacy check: no raw filenames or absolute paths leaked
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("secret-session-");
    expect(serialized).not.toContain(stateDir);

    const formattedZh = formatAnomalySummaryLines(summary, "zh").join("\n");
    expect(formattedZh).toContain("$AGY_FAST_STATE_DIR");
    expect(formattedZh).toContain("ttft_spike");
    expect(formattedZh).toContain("cache_collapse");
    expect(formattedZh).toContain("rate_limit_429");
    expect(formattedZh).not.toContain("secret-session-");
    expect(formattedZh).not.toContain(stateDir);
  });

  it("probes optional agy-fast bridge as ready vs degraded", async () => {
    const stateDir = await makeTempDir("agycraft-state-");
    const fakeHome = await makeTempDir("agycraft-home-");
    const pluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({ name: "agy-fast", version: "1.4.2" }),
      "utf8",
    );
    await writeFile(
      path.join(pluginDir, "hooks.json"),
      JSON.stringify({ PreToolUse: [{ command: "polling-guard" }] }),
      "utf8",
    );

    const ready = await collectAnomalySummary({
      env: { AGY_FAST_STATE_DIR: stateDir },
      homeDir: fakeHome,
      nowMs: 10_000,
      locale: "en",
    });
    expect(ready.agy_fast_bridge.detected).toBe(true);
    expect(ready.agy_fast_bridge.status).toBe("ready");
    expect(ready.agy_fast_bridge.plugin_version).toBe("1.4.2");
    expect(ready.agy_fast_bridge.hooks_detected).toBe(true);
    expect(ready.agy_fast_bridge.hooks_signal).toBe("pre-tool-use+polling-guard");
    expect(ready.agy_fast_bridge.state_dir_exists).toBe(true);
    expect(ready.agy_fast_bridge.state_dir_writable).toBe(true);

    // Missing hook signal -> degraded
    await writeFile(
      path.join(pluginDir, "hooks.json"),
      JSON.stringify({ PostInvocation: [] }),
      "utf8",
    );
    const degraded = await collectAnomalySummary({
      env: { AGY_FAST_STATE_DIR: stateDir },
      homeDir: fakeHome,
      nowMs: 10_000,
      locale: "zh",
    });
    expect(degraded.agy_fast_bridge.detected).toBe(true);
    expect(degraded.agy_fast_bridge.status).toBe("degraded");
    expect(degraded.agy_fast_bridge.hooks_detected).toBe(false);
    expect(degraded.agy_fast_bridge.recommendation).toBeTruthy();

    // AGY_FAST_PLUGIN_DIR override
    const customPluginDir = await makeTempDir("agycraft-custom-plugin-");
    await writeFile(
      path.join(customPluginDir, "plugin.json"),
      JSON.stringify({ version: "2.0.0" }),
      "utf8",
    );
    await writeFile(
      path.join(customPluginDir, "hooks.json"),
      JSON.stringify({ hooks: ["pre-tool-use"] }),
      "utf8",
    );
    const viaEnv = await collectAnomalySummary({
      env: { AGY_FAST_PLUGIN_DIR: customPluginDir, AGY_FAST_STATE_DIR: stateDir },
      homeDir: await makeTempDir("agycraft-empty-home-"),
      nowMs: 10_000,
      locale: "en",
    });
    expect(viaEnv.agy_fast_bridge.detected).toBe(true);
    expect(viaEnv.agy_fast_bridge.status).toBe("ready");
    expect(viaEnv.agy_fast_bridge.plugin_version).toBe("2.0.0");
  });

  it("integrates cleanly with doctor (silent when clean) and trace-summary formatter", async () => {
    const emptyState = await makeTempDir("agycraft-doc-clean-");
    const fakeHome = await makeTempDir("agycraft-doc-home-");
    const cleanReport = await runDoctor({
      cwd: fakeHome,
      homeDir: fakeHome,
      env: { AGY_FAST_STATE_DIR: emptyState },
      skipBinaryChecks: true,
      brainDir: null,
      nowMs: 100_000,
    });
    expect(cleanReport.checks.find((c) => c.id === "anomaly_bridge_summary")).toBeUndefined();
    expect(formatDoctorReport(cleanReport)).not.toContain("--- Anomaly Summary");

    // With active anomaly -> doctor reports warn + summary lines
    await writeFile(
      path.join(emptyState, "sess.anomaly.json"),
      JSON.stringify({
        v: 1,
        kind: "ttft_spike",
        reason: "slow",
        consecutive: 2,
        ttft_ms: 40_000,
        detected_at: 99_000,
        expires_at: 120_000,
      }),
      "utf8",
    );
    const warnReport = await runDoctor({
      cwd: fakeHome,
      homeDir: fakeHome,
      env: { AGY_FAST_STATE_DIR: emptyState },
      skipBinaryChecks: true,
      brainDir: null,
      nowMs: 100_000,
    });
    const anomalyCheck = warnReport.checks.find((c) => c.id === "anomaly_bridge_summary");
    expect(anomalyCheck?.severity).toBe("warn");
    expect(formatDoctorReport(warnReport)).toContain("--- Anomaly Summary");

    // trace-summary formatter hides section when zero markers and appends when markers exist
    const baseTrace = makeBaseTraceReport();
    expect(formatTraceSummaryReport(baseTrace)).not.toContain("Anomaly 离线汇总");

    const traceWithAnomaly: TraceSummaryReport = {
      ...baseTrace,
      anomaly_summary: warnReport.anomaly_summary,
    };
    const formattedTrace = formatTraceSummaryReport(traceWithAnomaly);
    expect(formattedTrace).toContain("Anomaly 离线汇总");
    expect(formattedTrace).toContain("ttft_spike");
  });

  it("continues checking hooks/hooks.json when root hooks.json has no matching signal", async () => {
    const fakeHome = await makeTempDir("agycraft-home-hooks-");
    const stateDir = await makeTempDir("agycraft-state-hooks-");
    const pluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
    await mkdir(path.join(pluginDir, "hooks"), { recursive: true });
    await writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify({ version: "1.2.3" }), "utf8");
    await writeFile(path.join(pluginDir, "hooks.json"), JSON.stringify({ hooks: {} }), "utf8");
    await writeFile(
      path.join(pluginDir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: ["polling-guard"] } }),
      "utf8",
    );

    const summary = await collectAnomalySummary({
      stateDir,
      homeDir: fakeHome,
      env: {},
      nowMs: 100_000,
      locale: "en",
    });

    expect(summary.agy_fast_bridge.hooks_detected).toBe(true);
    expect(summary.agy_fast_bridge.hooks_signal).toBe("pre-tool-use+polling-guard");
  });
});
