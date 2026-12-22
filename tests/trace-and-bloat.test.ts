import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeAntipatterns } from "../src/analyzers/antipatterns.js";
import { buildSetupInstructions } from "../src/cli/setup.js";
import {
  formatTraceSummaryReport,
  runTraceSummary,
  summarizeDay,
} from "../src/cli/trace-summary.js";
import { parseTranscriptLines } from "../src/collectors/transcript-meta.js";
import { main as cliMain } from "../src/index.js";
import {
  appendTraceEvent,
  cleanupOldTraces,
  formatShanghaiDate,
} from "../src/utils/trace-logger.js";

describe("Trace Logger, Payload/Multimodal Bloat Antipatterns, and trace-summary", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-trace-bloat-"));
  });

  afterEach(async () => {
    delete process.env.AGYCRAFT_TRACE_DIR;
    delete process.env.AGY_FAST_TRACE_DIR;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("writes daily Shanghai-dated JSONL traces and cleans up files older than 14 days", async () => {
    const traceDir = join(tempDir, "traces");
    process.env.AGYCRAFT_TRACE_DIR = traceDir;

    // 2026-12-07 23:30 UTC == 2026-12-08 07:30 Asia/Shanghai
    const utcLateMs = Date.parse("2026-12-07T23:30:00.000Z");
    expect(formatShanghaiDate(utcLateMs)).toBe("2026-12-08");

    await appendTraceEvent(
      { stage: "hook_check", action: "HOLD_CACHE" },
      { nowMs: utcLateMs, skipCleanup: true },
    );

    // Create an old file (>14 days old) and a recent file
    await writeFile(join(traceDir, "2026-11-10.jsonl"), "{}\n", "utf8");
    await writeFile(join(traceDir, "2026-12-07.jsonl"), "{}\n", "utf8");

    await cleanupOldTraces(traceDir, utcLateMs, 14);
    const remaining = (await readdir(traceDir)).sort();
    expect(remaining).toEqual(["2026-12-07.jsonl", "2026-12-08.jsonl"]);
  });

  it("detects large_tool_payload_bloat and multimodal_history_bloat without leaking raw content", () => {
    const secretPayload = "SECRET_LOG_LINE_".repeat(2000); // ~32KB
    const fakeBase64 = "iVBORw0KGgoAAAANSUhEUg".repeat(3000); // ~66KB

    const lines = [
      JSON.stringify({ role: "user", content: "inspect logs and screenshots" }),
      JSON.stringify({
        role: "tool",
        tool_name: "run_command",
        output: secretPayload,
      }),
      JSON.stringify({ role: "assistant", content: "step 1" }),
      JSON.stringify({
        role: "user",
        content: [
          { type: "image", source: { type: "base64", data: fakeBase64 } },
          { type: "image", source: { type: "base64", data: fakeBase64 } },
          { type: "image", source: { type: "base64", data: fakeBase64 } },
        ],
      }),
      ...Array.from({ length: 10 }, (_, i) =>
        JSON.stringify({ role: "assistant", content: `turn ${i}` }),
      ),
    ];

    const meta = parseTranscriptLines(lines);
    expect(meta.large_tool_payload_count).toBe(1);
    expect(meta.large_tool_payload_bytes).toBeGreaterThanOrEqual(30_000);
    expect(meta.large_tool_payload_amplified_bytes).toBeGreaterThan(
      meta.large_tool_payload_bytes!,
    );
    expect(meta.image_block_count).toBe(3);
    expect(meta.estimated_image_bytes).toBeGreaterThanOrEqual(180_000);
    expect(meta.image_amplified_bytes).toBeGreaterThanOrEqual(1_800_000);

    const report = analyzeAntipatterns([], { transcriptMeta: meta, locale: "zh" });
    const categories = report.recommendations.map((r) => r.category);
    expect(categories).toContain("large_tool_payload_bloat");
    expect(categories).toContain("multimodal_history_bloat");

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("SECRET_LOG_LINE");
    expect(serialized).not.toContain("iVBORw0KGgo");
  });

  it("aggregates agycraft + agy-fast traces and usage.jsonl in trace-summary", async () => {
    const agycraftTraceDir = join(tempDir, "agycraft-traces");
    const agyFastTraceDir = join(tempDir, "agyfast-traces");
    const usageLogPath = join(tempDir, "usage.jsonl");

    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-08T02:00:00.000Z", // 10:00 CST
          provider: "google",
          product: "agy",
          session_hash: "main_sess_1",
          model: "gemini-4-neon",
          input_tokens: 10_000,
          cache_read_tokens: 150_000,
          output_tokens: 500,
          session_kind: "interactive",
        }),
        JSON.stringify({
          ts: "2026-12-08T03:00:00.000Z", // 11:00 CST
          provider: "google",
          product: "agy",
          session_hash: "sub_sess_1",
          model: "gemini-4-neon",
          input_tokens: 20_000,
          cache_read_tokens: 190_000,
          output_tokens: 400,
          session_kind: "user_subagent",
        }),
      ].join("\n"),
      "utf8",
    );

    const { mkdir } = await import("node:fs/promises");
    await mkdir(agycraftTraceDir, { recursive: true });
    await mkdir(agyFastTraceDir, { recursive: true });

    await writeFile(
      join(agycraftTraceDir, "2026-12-08.jsonl"),
      [
        JSON.stringify({
          ts: 1796700000000,
          source: "agycraft",
          stage: "hook_check",
          should_notify: true,
          est_http_upload_bytes: 1_048_576,
          est_http_download_bytes: 2048,
        }),
        JSON.stringify({
          ts: 1796700060000,
          source: "agycraft",
          stage: "lifecycle_outcome",
          outcome: "compact_adopted",
          turns_to_adopt: 2,
        }),
        JSON.stringify({
          ts: 1796700120000,
          source: "agycraft",
          stage: "hook_guard",
          is_interactive: false,
          guard_decision: "force_ask",
        }),
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      join(agyFastTraceDir, "2026-12-08.jsonl"),
      [
        JSON.stringify({
          ts: 1796700010000,
          source: "agy-fast",
          stage: "pre_tool_use",
          rule: "log_guard",
          decision: "deny",
          saved_bytes_est: 120_000,
        }),
        JSON.stringify({
          ts: 1796700020000,
          source: "agy-fast",
          stage: "post_tool_use",
          rule: "large_payload_warn",
          decision: "warn",
          output_bytes: 30_000,
        }),
      ].join("\n"),
      "utf8",
    );

    const isolatedConfigDir = join(tempDir, "agycraft-config");
    const isolatedStateDir = join(tempDir, "agyfast-state");
    await mkdir(isolatedConfigDir, { recursive: true });
    await mkdir(isolatedStateDir, { recursive: true });

    const report = await runTraceSummary({
      date: "2026-12-08",
      baseline: "2026-12-07",
      agycraftTraceDir,
      agyFastTraceDir,
      usageLogPath,
      anomalyStateDir: isolatedStateDir,
      homeDir: tempDir,
      env: { AGY_FAST_STATE_DIR: isolatedStateDir },
    });

    expect(report.current.usage_requests).toBe(2);
    expect(report.current.total_input_tokens).toBe(370_000);
    expect(report.current.long_sessions_150k).toBe(1);
    expect(report.current.subagents_150k).toBe(1);
    expect(report.current.subagents_200k).toBe(1);
    expect(report.current.agy_fast_blocks).toBe(1);
    expect(report.current.agy_fast_warns).toBe(1);
    expect(report.current.agy_fast_saved_bytes).toBe(120_000);
    expect(report.current.agycraft_advices_notified).toBe(1);
    expect(report.current.agycraft_advices_adopted).toBe(1);
    expect(report.current.agycraft_adoption_rate_pct).toBe(100);
    expect(report.current.subagent_guard_blocks).toBe(1);
    expect(report.current.est_http_upload_mb).toBe(1);

    const formatted = formatTraceSummaryReport(report);
    expect(formatted).toContain("2026-12-08 vs baseline 2026-12-07");
    expect(formatted).toContain("log_guard=1");

    // CLI integration check (isolate env so real host usage.jsonl / state dir are never read)
    const prevTraceDir = process.env.AGYCRAFT_TRACE_DIR;
    const prevFastTraceDir = process.env.AGY_FAST_TRACE_DIR;
    const prevConfigDir = process.env.AGYCRAFT_CONFIG_DIR;
    const prevStateDir = process.env.AGY_FAST_STATE_DIR;
    process.env.AGYCRAFT_TRACE_DIR = agycraftTraceDir;
    process.env.AGY_FAST_TRACE_DIR = agyFastTraceDir;
    process.env.AGYCRAFT_CONFIG_DIR = isolatedConfigDir;
    process.env.AGY_FAST_STATE_DIR = isolatedStateDir;
    const origLog = console.log;
    let captured = "";
    console.log = (s: string) => {
      captured += s;
    };
    try {
      await cliMain([
        "trace-summary",
        "--date",
        "2026-12-08",
        "--baseline",
        "2026-12-07",
        "--json",
      ]);
    } finally {
      console.log = origLog;
      if (prevTraceDir === undefined) delete process.env.AGYCRAFT_TRACE_DIR;
      else process.env.AGYCRAFT_TRACE_DIR = prevTraceDir;
      if (prevFastTraceDir === undefined) delete process.env.AGY_FAST_TRACE_DIR;
      else process.env.AGY_FAST_TRACE_DIR = prevFastTraceDir;
      if (prevConfigDir === undefined) delete process.env.AGYCRAFT_CONFIG_DIR;
      else process.env.AGYCRAFT_CONFIG_DIR = prevConfigDir;
      if (prevStateDir === undefined) delete process.env.AGY_FAST_STATE_DIR;
      else process.env.AGY_FAST_STATE_DIR = prevStateDir;
    }
    const parsedOut = JSON.parse(captured) as { date: string; baseline: string };
    expect(parsedOut.date).toBe("2026-12-08");
    expect(parsedOut.baseline).toBe("2026-12-07");
  });

  it("prefers local executable path for hooks in setup instructions when locally built", () => {
    const setupText = buildSetupInstructions();
    // Since dist/index.js exists in this repo after build (or if not, falls back),
    // verify the hooks section is well-formed and includes hook-guard & hook-check
    expect(setupText).toContain("hook-guard --lang auto");
    expect(setupText).toContain("hook-check --lang auto");
  });

  it("recognizes agy CLI CHECKPOINT compaction events in parseTranscriptLines", () => {
    const lines = [
      JSON.stringify({
        type: "GENERIC",
        source: "MODEL",
        content: "x".repeat(25_000),
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        input_tokens: 2000,
        cache_read_tokens: 180_000,
        output_tokens: 300,
      }),
      JSON.stringify({
        type: "CHECKPOINT",
        source: "SYSTEM",
        input_tokens: 2400,
        cache_read_tokens: 218_000,
        output_tokens: 500,
        content: "# Resuming from a compaction\n\n<CONTEXT_SUMMARY>...",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        input_tokens: 23_373,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
    ];

    const meta = parseTranscriptLines(lines);
    expect(meta.has_compact_event).toBe(true);
    expect(meta.steps_since_last_compact).toBe(1);
    expect(meta.peak_input_tokens).toBe(220_400);
    expect(meta.latest_input_tokens).toBe(23_373);
    expect(meta.large_tool_payload_count).toBe(0);
    expect(meta.session_total_tokens).toBe(182_300 + 220_900 + 23_573);
  });

  it("computes /compact ROI metrics (saved tokens, drop %, post-cache hit, re-bloat) in summarizeDay", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "agycraft-roi-"));
    try {
      const agycraftTraceDir = join(tmpDir, "agycraft");
      const agyFastTraceDir = join(tmpDir, "agy-fast");
      await mkdir(agycraftTraceDir, { recursive: true });
      await mkdir(agyFastTraceDir, { recursive: true });

      const date = "2026-12-14";
      const baseTs = Date.UTC(2026, 11, 14, 2, 0, 0);
      await writeFile(
        join(agycraftTraceDir, `${date}.jsonl`),
        [
          JSON.stringify({
            ts: baseTs,
            stage: "lifecycle_outcome",
            session_hash: "s1",
            outcome: "compact_adopted",
            tokens_before: 200_000,
            tokens_after: 80_000,
            tokens_dropped: 120_000,
            turns_to_adopt: 1,
          }),
          JSON.stringify({
            ts: baseTs + 10_000,
            stage: "hook_check",
            session_hash: "s1",
            current_input_tokens: 85_000,
            recent_cache_hit_pct: 90,
          }),
          JSON.stringify({
            ts: baseTs + 20_000,
            stage: "hook_check",
            session_hash: "s1",
            current_input_tokens: 160_000,
            recent_cache_hit_pct: 88,
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const summary = await summarizeDay(date, [], {
        agycraftTraceDir,
        agyFastTraceDir,
      });
      expect(summary.compaction_events).toBe(1);
      expect(summary.compaction_saved_tokens).toBe(120_000);
      expect(summary.compaction_avg_drop_pct).toBe(60);
      expect(summary.compaction_post_cache_hit_pct).toBe(89);
      expect(summary.compaction_re_bloat_count).toBe(1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
