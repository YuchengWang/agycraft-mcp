import { describe, expect, it } from "vitest";
import { analyzeAntipatterns } from "../src/analyzers/antipatterns.js";
import {
  analyzeToolEfficiency,
  buildToolEfficiencyRecommendations,
  redactFilePath,
} from "../src/analyzers/tool-efficiency.js";

describe("analyzeToolEfficiency", () => {
  it("handles empty and undefined input safely with zero fabricated values", () => {
    const emptyFromUndef = analyzeToolEfficiency(undefined);
    const emptyFromObj = analyzeToolEfficiency({});

    expect(emptyFromUndef).toEqual(emptyFromObj);
    expect(emptyFromUndef.interval_duplicate_reads).toMatchObject({
      window_minutes: 60,
      total_reads: 0,
      duplicate_hits: 0,
      consecutive_full_reads: 0,
      duplicate_rate_pct: 0,
      estimated_wasted_tokens: 0,
      top_files: [],
    });
    expect(emptyFromUndef.serial_fragment_calls).toMatchObject({
      total_run_commands: 0,
      serial_run_commands: 0,
      total_read_files: 0,
      serial_read_files: 0,
      combined_serial_ratio_pct: 0,
      max_streak: 0,
    });
    expect(emptyFromUndef.noisy_commands).toMatchObject({
      byte_threshold: 8192,
      total_commands: 0,
      noisy_count: 0,
      noisy_ratio_pct: 0,
      total_noisy_bytes: 0,
      estimated_wasted_tokens: 0,
    });
    expect(emptyFromUndef.mcp_polling_storm).toMatchObject({
      window_seconds: 60,
      total_polling_calls: 0,
      repeat_hits: 0,
      max_streak: 0,
      storm_detected: false,
      polling_tools: [],
      estimated_wasted_tokens: 0,
    });
    expect(emptyFromUndef.subagent_routing_mismatch).toMatchObject({
      total_subagent_calls: 0,
      lightweight_calls: 0,
      mismatched_calls: 0,
      mismatch_ratio_pct: 0,
      inherit_count: 0,
      heavy_model_count: 0,
      heavy_models: [],
    });
  });

  it("redacts absolute and parent-traversal paths while preserving clean relative paths", () => {
    const posix = redactFilePath("/home/alice/secret/project/src/auth.ts");
    expect(posix).toMatch(/^auth\.ts#[0-9a-f]{8}$/);
    expect(posix).not.toContain("/home/alice");

    const home = redactFilePath("~/private/config.json");
    expect(home).toMatch(/^config\.json#[0-9a-f]{8}$/);
    expect(home).not.toContain("~");

    const win = redactFilePath("C:\\Users\\bob\\repo\\index.ts");
    expect(win).toMatch(/^index\.ts#[0-9a-f]{8}$/);
    expect(win).not.toContain("bob");

    const traversal = redactFilePath("../secret/env.ts");
    expect(traversal).toMatch(/^env\.ts#[0-9a-f]{8}$/);

    expect(redactFilePath("src/analyzers/tool-efficiency.ts")).toBe(
      "src/analyzers/tool-efficiency.ts",
    );
  });

  it("detects interval-covered duplicate reads and consecutive full reads within window only", () => {
    const baseTs = 1_700_000_000_000;
    const report = analyzeToolEfficiency({
      readEvents: [
        // Full read followed by ranged read covered by full read
        { ts: baseTs, path: "/home/alice/app/src/a.ts", estimatedTokens: 1500 },
        {
          ts: baseTs + 10 * 60_000,
          path: "/home/alice/app/src/a.ts",
          startLine: 10,
          endLine: 40,
          estimatedTokens: 300,
        },
        // Wider range covering narrower range
        {
          ts: baseTs,
          path: "src/b.ts",
          startLine: 1,
          endLine: 120,
          estimatedTokens: 900,
        },
        {
          ts: baseTs + 5 * 60_000,
          path: "src/b.ts",
          startLine: 20,
          endLine: 80,
          estimatedTokens: 450,
        },
        // Partial overlap (NOT covered)
        {
          ts: baseTs + 6 * 60_000,
          path: "src/b.ts",
          startLine: 80,
          endLine: 160,
          estimatedTokens: 500,
        },
        // Consecutive full read inside window
        { ts: baseTs, path: "src/c.ts", estimatedTokens: 1000 },
        { ts: baseTs + 15 * 60_000, path: "src/c.ts", estimatedTokens: 1000 },
        // Same file outside 60m window (NOT duplicate)
        { ts: baseTs + 90 * 60_000, path: "src/c.ts", estimatedTokens: 1000 },
        // Different file (NOT duplicate)
        { ts: baseTs + 1 * 60_000, path: "src/d.ts", estimatedTokens: 400 },
      ],
    });

    const dup = report.interval_duplicate_reads;
    expect(dup.total_reads).toBe(9);
    expect(dup.duplicate_hits).toBe(3);
    expect(dup.consecutive_full_reads).toBe(1);
    expect(dup.estimated_wasted_tokens).toBe(300 + 450 + 1000);
    expect(dup.top_files.some((f) => f.file.includes("/home/alice"))).toBe(false);
    expect(dup.top_files.some((f) => /^a\.ts#[0-9a-f]{8}$/.test(f.file))).toBe(true);
  });

  it("detects serial fragment calls both in sequence and grouped by turn", () => {
    const seqReport = analyzeToolEfficiency({
      toolCalls: [
        { tool: "run_command" },
        { tool: "run_command" },
        { tool: "run_command" },
        { tool: "mcp_agy-fast_fast_run_checks", isBatch: true },
        { tool: "read_file" },
        { tool: "read_file" },
        { tool: "read_file", isBatch: true },
        { tool: "run_command" },
      ],
    });

    expect(seqReport.serial_fragment_calls).toMatchObject({
      total_run_commands: 4,
      serial_run_commands: 3,
      serial_run_command_ratio_pct: 75,
      max_run_command_streak: 3,
      total_read_files: 3,
      serial_read_files: 2,
      max_read_file_streak: 2,
      max_streak: 3,
    });

    const turnReport = analyzeToolEfficiency({
      toolCalls: [
        { turn: 1, tool: "read_file" },
        { turn: 1, tool: "read_file" }, // parallel in turn 1
        { turn: 2, tool: "run_command" },
        { turn: 3, tool: "run_command" },
        { turn: 4, tool: "run_command" },
      ],
    });

    expect(turnReport.serial_fragment_calls.serial_read_files).toBe(0);
    expect(turnReport.serial_fragment_calls.serial_run_commands).toBe(3);
    expect(turnReport.serial_fragment_calls.max_run_command_streak).toBe(3);

    const aggReport = analyzeToolEfficiency({
      serialCounts: {
        totalRunCommands: 10,
        serialRunCommands: 6,
        maxRunCommandStreak: 4,
        totalReadFiles: 8,
        serialReadFiles: 4,
        maxReadFileStreak: 3,
      },
    });
    expect(aggReport.serial_fragment_calls.combined_serial_ratio_pct).toBe(55.6);
    expect(aggReport.serial_fragment_calls.max_streak).toBe(4);
  });

  it("detects noisy uncompacted run_command outputs and ignores compact/small commands", () => {
    const report = analyzeToolEfficiency({
      toolCalls: [
        { tool: "run_command", command: "git diff", outputBytes: 16_384 },
        { tool: "run_command", command: "git diff --stat", outputBytes: 12_000 },
        { tool: "run_command", command: "cat big.log | tail -n 50", outputBytes: 10_000 },
        { tool: "run_command", command: "npm test", outputBytes: 4_096 },
        { tool: "run_command", command: "pytest", outputBytes: 24_576, estimatedTokens: 5000 },
        { tool: "run_command", args: { outputMode: "compact" }, outputBytes: 14_000 },
      ],
    });

    expect(report.noisy_commands).toMatchObject({
      byte_threshold: 8192,
      total_commands: 6,
      noisy_count: 2,
      noisy_ratio_pct: 33.3,
      total_noisy_bytes: 16_384 + 24_576,
    });
    expect(report.noisy_commands.estimated_wasted_tokens).toBe(
      Math.round((16_384 - 2048) / 4) + 5000,
    );
  });

  it("detects MCP status polling storms within short window and falls back to transcriptMeta", () => {
    const baseTs = 1_700_000_000_000;
    const report = analyzeToolEfficiency({
      toolCalls: [
        { ts: baseTs, tool: "manage_task", action: "status", estimatedTokens: 200 },
        { ts: baseTs + 5_000, tool: "manage_task", action: "list", estimatedTokens: 200 },
        { ts: baseTs + 10_000, tool: "poll_monitor_events", estimatedTokens: 300 },
        { ts: baseTs + 15_000, tool: "poll_monitor_events", estimatedTokens: 300 },
        { ts: baseTs + 20_000, tool: "manage_task", action: "kill" },
        { ts: baseTs + 120_000, tool: "poll_monitor_events", estimatedTokens: 300 }, // outside 60s
      ],
    });

    expect(report.mcp_polling_storm.total_polling_calls).toBe(5);
    expect(report.mcp_polling_storm.repeat_hits).toBe(2);
    expect(report.mcp_polling_storm.max_streak).toBe(4);
    expect(report.mcp_polling_storm.storm_detected).toBe(true);
    expect(report.mcp_polling_storm.polling_tools).toEqual([
      "manage_task",
      "poll_monitor_events",
    ]);
    expect(report.mcp_polling_storm.estimated_wasted_tokens).toBe(500);

    const fallbackReport = analyzeToolEfficiency({
      transcriptMeta: {
        total_steps: 20,
        user_turns: 2,
        assistant_turns: 5,
        tool_call_count: 10,
        tool_error_count: 0,
        max_consecutive_tool_failures: 0,
        consecutive_failure_tool_type: null,
        has_compact_event: false,
        steps_since_last_compact: 20,
        loop_detected: false,
        polling_sequence_count: 6,
        polling_dup_count: 4,
        polling_streak_max: 4,
        polling_loop_detected: true,
        polling_tools: ["manage_task"],
        polling_wasted_tokens: 1800,
      },
    });
    expect(fallbackReport.mcp_polling_storm.storm_detected).toBe(true);
    expect(fallbackReport.mcp_polling_storm.repeat_hits).toBe(4);
    expect(fallbackReport.mcp_polling_storm.estimated_wasted_tokens).toBe(1800);
  });

  it("flags lightweight/mechanical subagents using inherit or heavy models", () => {
    const report = analyzeToolEfficiency({
      subagentEvents: [
        { taskType: "read-only explorer", requestedModel: "inherit" },
        { description: "summarize screenshot image", routedModel: "gemini-2.5-pro" },
        { taskType: "unit test runner", routedModel: "claude-opus-4" },
        { taskType: "search repo", routedModel: "flash-lite" },
        { taskType: "architecture design", routedModel: "carbon-medium" },
      ],
    });

    expect(report.subagent_routing_mismatch).toMatchObject({
      total_subagent_calls: 5,
      lightweight_calls: 4,
      mismatched_calls: 3,
      mismatch_ratio_pct: 75,
      inherit_count: 1,
      heavy_model_count: 2,
      heavy_models: ["claude-opus-4", "gemini-2.5-pro"],
    });
  });

  it("generates localized en and zh recommendations", () => {
    const report = analyzeToolEfficiency({
      readEvents: [
        { ts: 1000, path: "/home/u/a.ts", estimatedTokens: 1000 },
        { ts: 2000, path: "/home/u/a.ts", startLine: 1, endLine: 10, estimatedTokens: 200 },
        { ts: 3000, path: "/home/u/a.ts", estimatedTokens: 1000 },
      ],
      toolCalls: [
        { ts: 1000, tool: "run_command", command: "git log", outputBytes: 16_000 },
        { ts: 2000, tool: "run_command", command: "git diff", outputBytes: 16_000 },
        { ts: 3000, tool: "run_command", command: "npm test", outputBytes: 2_000 },
        { ts: 4000, tool: "job_status", estimatedTokens: 100 },
        { ts: 5000, tool: "job_status", estimatedTokens: 100 },
        { ts: 6000, tool: "job_status", estimatedTokens: 100 },
      ],
      subagentEvents: [{ taskType: "grep search", requestedModel: "neon" }],
    });

    const enRecs = buildToolEfficiencyRecommendations(report, "en");
    const zhRecs = buildToolEfficiencyRecommendations(report, "zh");

    const enCats = new Set(enRecs.map((r) => r.category));
    expect(enCats.has("interval_duplicate_read")).toBe(true);
    expect(enCats.has("serial_fragment_calls")).toBe(true);
    expect(enCats.has("noisy_command_bloat")).toBe(true);
    expect(enCats.has("mcp_polling_storm")).toBe(true);
    expect(enCats.has("subagent_model_routing_mismatch")).toBe(true);

    expect(enRecs.every((r) => !/[\u4e00-\u9fff]/.test(r.title))).toBe(true);
    expect(zhRecs.every((r) => /[\u4e00-\u9fff]/.test(r.title))).toBe(true);
  });

  it("integrates with analyzeAntipatterns while preserving backward compatibility", () => {
    const baseReport = analyzeAntipatterns([], { nowMs: 1_700_000_000_000 });
    expect(baseReport.tool_efficiency).toBeUndefined();
    expect(baseReport.recommendations).toEqual([]);

    const hookedReport = analyzeAntipatterns([], {
      nowMs: 1_700_000_000_000,
      locale: "zh",
      toolEvents: {
        readEvents: [
          { ts: 1000, path: "/home/secret/f.ts", estimatedTokens: 1200 },
          { ts: 2000, path: "/home/secret/f.ts", estimatedTokens: 1200 },
          { ts: 3000, path: "/home/secret/f.ts", estimatedTokens: 1200 },
        ],
        toolCalls: [
          { ts: 1000, tool: "list_jobs" },
          { ts: 2000, tool: "list_jobs" },
          { ts: 3000, tool: "list_jobs" },
        ],
      },
    });

    expect(hookedReport.tool_efficiency).toBeDefined();
    expect(hookedReport.healthy).toBe(false);
    const cats = new Set(hookedReport.recommendations.map((r) => r.category));
    expect(cats.has("interval_duplicate_read")).toBe(true);
    expect(cats.has("mcp_polling_storm")).toBe(true);
    expect(hookedReport.tool_efficiency?.interval_duplicate_reads.top_files[0]?.file).not.toContain(
      "/home/secret",
    );
  });

  it("avoids false positives on non-polling list_* tools, distinguishes polling args, handles NaN timestamps, and redacts ~user/ paths", () => {
    const aliceHome = redactFilePath("~alice/.ssh/id_rsa");
    expect(aliceHome).toMatch(/^id_rsa#[0-9a-f]{8}$/);
    expect(aliceHome).not.toContain("alice");

    const report = analyzeToolEfficiency({
      readEvents: [
        { ts: 1000, path: "src/nan.ts", startLine: 1, endLine: 20, estimatedTokens: 200 },
        { ts: Number.NaN, path: "src/nan.ts", startLine: 1, endLine: 20, estimatedTokens: 200 },
      ],
      toolCalls: [
        { ts: 1000, turn: 1, tool: "list_dir", args: { path: "src" } },
        { ts: 2000, turn: 2, tool: "list_files", args: { path: "tests" } },
        { ts: 3000, turn: 3, tool: "list_resources", args: { server: "alpha" } },
        { ts: 4000, turn: 4, tool: "list_dir", args: { path: "docs" } },
        { ts: 5000, turn: 5, tool: "manage_task", action: "status", args: { TaskId: "a" } },
        { ts: 6000, turn: 6, tool: "manage_task", action: "status", args: { TaskId: "b" } },
        { ts: 7000, turn: Number.NaN, tool: "job_status", args: { id: "x" } },
        { ts: Number.NaN, turn: 8, tool: "job_status", args: { id: "x" } },
      ],
    });

    expect(report.mcp_polling_storm.polling_tools).not.toContain("list_dir");
    expect(report.mcp_polling_storm.polling_tools).not.toContain("list_files");
    expect(report.mcp_polling_storm.polling_tools).not.toContain("list_resources");
    // Two distinct TaskIds -> 0 repeat_hits for manage_task; one repeat for job_status{id:"x"} with NaN ts treated as untimestamped
    expect(report.mcp_polling_storm.repeat_hits).toBe(1);
    expect(report.mcp_polling_storm.storm_detected).toBe(true);
    // NaN timestamp in readEvents falls back safely without crashing
    expect(report.interval_duplicate_reads.total_reads).toBe(2);
  });

  it("does not copy global tool_efficiency into multi-channel child reports", () => {
    const baseTs = 1_700_000_000_000;
    const report = analyzeAntipatterns(
      [
        {
          ts: new Date(baseTs).toISOString(),
          provider: "google",
          product: "agy",
          auth_mode: "google_oauth",
          session_hash: "s1",
          model: "gemini-4-neon",
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        },
        {
          ts: new Date(baseTs).toISOString(),
          provider: "google",
          product: "agy",
          auth_mode: "vertex_ai",
          session_hash: "s2",
          model: "gemini-4-neon",
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        },
      ],
      {
        nowMs: baseTs + 1000,
        authMode: "all",
        toolEvents: {
          toolCalls: [
            { ts: baseTs, tool: "list_jobs" },
            { ts: baseTs + 1000, tool: "list_jobs" },
            { ts: baseTs + 2000, tool: "list_jobs" },
          ],
        },
      },
    );

    expect(report.tool_efficiency).toBeDefined();
    expect(report.channel_reports).toBeDefined();
    for (const child of Object.values(report.channel_reports ?? {})) {
      expect(child.tool_efficiency).toBeUndefined();
    }
  });
});
