import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateSessionLifecycle,
  type SessionLifecycleMetrics,
} from "../src/analyzers/session-lifecycle.js";
import {
  formatHookCheckOutput,
  parseStopHookContext,
  runHookCheck,
} from "../src/cli/hook-check.js";
import { main as cliMain } from "../src/index.js";

function makeMetrics(
  overrides: Partial<SessionLifecycleMetrics> = {},
): SessionLifecycleMetrics {
  return {
    session_hash: "sess_abc123",
    is_interactive: true,
    planner_turns_since_compact: 35,
    current_input_tokens: 80_000,
    recent_cache_hit_pct: 95,
    idle_gap_sec: 10,
    recent_429_count: 0,
    recent_overflow_count: 0,
    model_context_limit: 512_000,
    ...overrides,
  };
}

describe("Session Lifecycle State Machine & Hook Check (P0 + P2)", () => {
  const nowMs = Date.parse("2026-12-02T10:00:00.000Z");
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-lifecycle-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("holds cache below 120K and in 120K-150K warm cache zone", () => {
    const low = evaluateSessionLifecycle(
      makeMetrics({ current_input_tokens: 110_000 }),
      undefined,
      nowMs,
    );
    expect(low.decision.action).toBe("HOLD_CACHE");
    expect(low.decision.reason_code).toBe("BELOW_THRESHOLD");
    expect(low.decision.should_notify).toBe(false);

    const warm = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 145_000,
        recent_cache_hit_pct: 94,
        idle_gap_sec: 20,
      }),
      undefined,
      nowMs,
    );
    expect(warm.decision.action).toBe("HOLD_CACHE");
    expect(warm.decision.reason_code).toBe("WARM_CACHE_HOLD");
    expect(warm.decision.should_notify).toBe(false);
  });

  it("triggers SUGGEST_COMPACT at 150K-240K with warm cache and >=25 planner turns, and tightens cooldown in 180K-240K", () => {
    const tooFewTurns = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 155_000,
        recent_cache_hit_pct: 92,
        planner_turns_since_compact: 20,
      }),
      undefined,
      nowMs,
    );
    expect(tooFewTurns.decision.action).toBe("HOLD_CACHE");

    const compact150 = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 155_000,
        recent_cache_hit_pct: 95,
        planner_turns_since_compact: 25,
      }),
      undefined,
      { nowMs, locale: "zh" },
    );
    expect(compact150.decision.action).toBe("SUGGEST_COMPACT");
    expect(compact150.decision.reason_code).toBe("LATENCY_INFLECTION_COMPACT");
    expect(compact150.decision.should_notify).toBe(true);
    expect(compact150.decision.message).toContain("/compact");

    // 180K-240K tightens cooldown to 8 turns and emits stronger handoff/compact advice
    const compact184 = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 184_000,
        recent_cache_hit_pct: 96.2,
        planner_turns_since_compact: 35,
      }),
      undefined,
      { nowMs, locale: "zh" },
    );
    expect(compact184.decision.action).toBe("SUGGEST_COMPACT");
    expect(compact184.decision.should_notify).toBe(true);
    expect(compact184.decision.cooldown_until_turn).toBe(43);
    expect(compact184.decision.message).toContain("180K–240K");

    const renotifyAt8Turns = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 190_000,
        recent_cache_hit_pct: 96,
        planner_turns_since_compact: 43,
      }),
      compact184.nextState,
      { nowMs: nowMs + 301_000, locale: "zh" },
    );
    expect(renotifyAt8Turns.decision.should_notify).toBe(true);
  });

  it("triggers SUGGEST_NEW_SESSION on cold cache (>=100K & idle>=300s or hit<50%) and >=240K watermark", () => {
    const coldIdle = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 115_000,
        idle_gap_sec: 350,
        recent_cache_hit_pct: 92,
      }),
      undefined,
      nowMs,
    );
    expect(coldIdle.decision.action).toBe("SUGGEST_NEW_SESSION");
    expect(coldIdle.decision.reason_code).toBe("CACHE_EXPIRED_NEW_SESSION");
    expect(coldIdle.decision.should_notify).toBe(true);

    const coldHit = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 115_000,
        idle_gap_sec: 10,
        recent_cache_hit_pct: 40,
      }),
      undefined,
      nowMs,
    );
    expect(coldHit.decision.action).toBe("SUGGEST_NEW_SESSION");
    expect(coldHit.decision.reason_code).toBe("CACHE_EXPIRED_NEW_SESSION");

    const highWatermark = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 250_000,
        recent_cache_hit_pct: 95,
      }),
      undefined,
      nowMs,
    );
    expect(highWatermark.decision.action).toBe("SUGGEST_NEW_SESSION");
    expect(highWatermark.decision.reason_code).toBe("HIGH_WATERMARK_NEW_SESSION");
  });

  it("triggers URGENT_ROTATE on >=360K, >=70% window, overflow, or large-context 429", () => {
    const ceiling = evaluateSessionLifecycle(
      makeMetrics({ current_input_tokens: 365_000 }),
      undefined,
      nowMs,
    );
    expect(ceiling.decision.action).toBe("URGENT_ROTATE");
    expect(ceiling.decision.reason_code).toBe("CRITICAL_CEILING_OR_ERROR");

    const ratio70 = evaluateSessionLifecycle(
      makeMetrics({ current_input_tokens: 150_000, model_context_limit: 200_000 }),
      undefined,
      nowMs,
    );
    expect(ratio70.decision.action).toBe("URGENT_ROTATE");

    const overflow = evaluateSessionLifecycle(
      makeMetrics({ current_input_tokens: 90_000, recent_overflow_count: 1 }),
      undefined,
      nowMs,
    );
    expect(overflow.decision.action).toBe("URGENT_ROTATE");

    const rate429 = evaluateSessionLifecycle(
      makeMetrics({ current_input_tokens: 145_000, recent_429_count: 1 }),
      undefined,
      nowMs,
    );
    expect(rate429.decision.action).toBe("URGENT_ROTATE");
  });

  it("enforces hysteresis (120K-150K), tiered cooldowns, and >=40% drop / compact reset", () => {
    // 1. Enter SUGGEST_COMPACT at 165K
    const step1 = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 165_000,
        planner_turns_since_compact: 35,
      }),
      undefined,
      nowMs,
    );
    expect(step1.decision.action).toBe("SUGGEST_COMPACT");
    expect(step1.decision.should_notify).toBe(true);

    // 2. Drop to 135K (in 120K-150K band) -> hysteresis keeps SUGGEST_COMPACT, cooldown suppresses notify
    const step2 = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 135_000,
        planner_turns_since_compact: 38,
      }),
      step1.nextState,
      nowMs + 120_000,
    );
    expect(step2.decision.action).toBe("SUGGEST_COMPACT");
    expect(step2.decision.should_notify).toBe(false);

    // 3. Re-notify after >=15 turns and >=10m
    const step3 = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 175_000,
        planner_turns_since_compact: 50,
      }),
      step1.nextState,
      nowMs + 601_000,
    );
    expect(step3.decision.action).toBe("SUGGEST_COMPACT");
    expect(step3.decision.should_notify).toBe(true);

    // 4. >=40% drop (e.g. 220K -> 110K) resets state to HOLD_CACHE
    const step4 = evaluateSessionLifecycle(
      makeMetrics({
        current_input_tokens: 110_000,
        previous_input_tokens: 220_000,
        planner_turns_since_compact: 51,
      }),
      step3.nextState,
      nowMs + 610_000,
    );
    expect(step4.decision.action).toBe("HOLD_CACHE");
    expect(step4.decision.reset_applied).toBe(true);
  });

  it("surfaces >=150K SUGGEST_COMPACT and >=200K URGENT_ROTATE with subagent_anomaly for non-interactive subagents", () => {
    const subagent180k = evaluateSessionLifecycle(
      makeMetrics({
        is_interactive: false,
        current_input_tokens: 180_000,
        planner_turns_since_compact: 40,
      }),
      undefined,
      nowMs,
    );
    expect(subagent180k.decision.action).toBe("SUGGEST_COMPACT");
    expect(subagent180k.decision.should_notify).toBe(true);
    expect(subagent180k.decision.subagent_anomaly).toBeUndefined();

    const subagent210k = evaluateSessionLifecycle(
      makeMetrics({
        is_interactive: false,
        current_input_tokens: 210_000,
        planner_turns_since_compact: 45,
      }),
      undefined,
      nowMs,
    );
    expect(subagent210k.decision.action).toBe("URGENT_ROTATE");
    expect(subagent210k.decision.should_notify).toBe(true);
    expect(subagent210k.decision.subagent_anomaly).toBe(true);
  });

  it("hook-check reads tail 32KB in O(1), persists cooldown state, and always exits 0", async () => {
    const transcriptPath = join(tempDir, "large_transcript.jsonl");
    const stateFilePath = join(tempDir, "cache", "session_advice_state.json");

    // Create a >64KB transcript where USER_INPUT is at the very beginning
    const paddingLines = Array.from({ length: 400 }, (_, i) =>
      JSON.stringify({
        step_index: i + 2,
        type: "TOOL_CALL",
        tool_name: "read_file",
        padding: "x".repeat(140),
      }),
    );
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: new Date(nowMs - 60_000).toISOString(),
      }),
      ...paddingLines,
      JSON.stringify({
        step_index: 402,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 6_000,
        cache_read_tokens: 174_000,
        created_at: new Date(nowMs - 5_000).toISOString(),
      }),
    ];
    await writeFile(transcriptPath, lines.join("\n"), "utf8");

    const first = await runHookCheck({
      transcriptPath,
      stateFilePath,
      tailBytes: 32 * 1024,
      nowMs,
      lang: "zh",
    });
    expect(first.transcript_found).toBe(true);
    expect(first.metrics?.is_interactive).toBe(true);
    expect(first.metrics?.current_input_tokens).toBe(180_000);
    expect(first.decision.action).toBe("SUGGEST_COMPACT");
    expect(first.decision.should_notify).toBe(true);
    expect(first.decision.message).toContain("/compact");

    // Second immediate run should be suppressed by cooldown
    const second = await runHookCheck({
      transcriptPath,
      stateFilePath,
      tailBytes: 32 * 1024,
      nowMs: nowMs + 10_000,
      lang: "zh",
    });
    expect(second.decision.action).toBe("SUGGEST_COMPACT");
    expect(second.decision.should_notify).toBe(false);

    const saved = JSON.parse(await readFile(stateFilePath, "utf8")) as {
      sessions: Record<string, unknown>;
    };
    expect(Object.keys(saved.sessions)).toHaveLength(1);

    // Missing transcript should still succeed cleanly with exitCode 0
    process.exitCode = undefined;
    await cliMain([
      "hook-check",
      "--transcript",
      join(tempDir, "missing.jsonl"),
      "--state-file",
      stateFilePath,
      "--json",
    ]);
    expect(process.exitCode).toBe(0);
  });

  it("logs hook_check traces and records compact_adopted lifecycle_outcome when advice is adopted", async () => {
    const transcriptPath = join(tempDir, "adopt_transcript.jsonl");
    const stateFilePath = join(tempDir, "cache", "session_advice_state.json");
    const traceDir = join(tempDir, "traces");

    const initialLines = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: new Date(nowMs - 30_000).toISOString(),
      }),
      JSON.stringify({
        step_index: 30,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 8_000,
        cache_read_tokens: 152_000,
        output_tokens: 600,
        created_at: new Date(nowMs - 5_000).toISOString(),
      }),
    ];
    await writeFile(transcriptPath, initialLines.join("\n"), "utf8");

    const advised = await runHookCheck({
      transcriptPath,
      stateFilePath,
      traceDir,
      nowMs,
      lang: "zh",
    });
    expect(advised.decision.should_notify).toBe(true);
    expect(advised.decision.action).toBe("SUGGEST_COMPACT");

    const afterCompactLines = [
      ...initialLines,
      JSON.stringify({
        step_index: 31,
        type: "compact",
        created_at: new Date(nowMs + 10_000).toISOString(),
      }),
      JSON.stringify({
        step_index: 32,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 4_000,
        cache_read_tokens: 28_000,
        output_tokens: 300,
        created_at: new Date(nowMs + 15_000).toISOString(),
      }),
    ];
    await writeFile(transcriptPath, afterCompactLines.join("\n"), "utf8");

    const adopted = await runHookCheck({
      transcriptPath,
      stateFilePath,
      traceDir,
      nowMs: nowMs + 20_000,
      lang: "zh",
    });
    expect(adopted.decision.reset_applied).toBe(true);
    expect(adopted.decision.action).toBe("HOLD_CACHE");
    expect(adopted.celebration_message).toContain("/compact 止损生效");
    const agyCelebration = formatHookCheckOutput(adopted, "agy", false);
    expect(agyCelebration).toMatchObject({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: expect.stringContaining(adopted.celebration_message!),
          },
        },
      ],
    });
    expect(
      (agyCelebration as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> })
        .injectSteps[0]?.systemMessage.systemMessage,
    ).toContain("exact language of their current conversation");

    const { formatShanghaiDate } = await import("../src/utils/trace-logger.js");
    const traceFile = join(traceDir, `${formatShanghaiDate(nowMs)}.jsonl`);
    const traceRows = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    const hookChecks = traceRows.filter((r) => r.stage === "hook_check");
    const outcomes = traceRows.filter((r) => r.stage === "lifecycle_outcome");
    expect(hookChecks).toHaveLength(2);
    expect(hookChecks[0]?.est_http_upload_bytes).toBeGreaterThan(0);
    expect(hookChecks[0]?.est_http_download_bytes).toBe(2400);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      outcome: "compact_adopted",
      advised_action: "SUGGEST_COMPACT",
      tokens_before: 160_000,
      tokens_after: 32_000,
      tokens_dropped: 128_000,
    });
  });

  it("formats Stop hook JSON output for AGY (injectSteps) and Claude Code (block + systemMessage) with loop guards", () => {
    const agyCtx = parseStopHookContext(
      JSON.stringify({ executionNum: 0, transcript_path: "/tmp/t.jsonl" }),
      "auto",
    );
    expect(agyCtx).toEqual({
      format: "agy",
      stopHookActive: false,
      transcriptPath: "/tmp/t.jsonl",
    });

    const agyGuardCtx = parseStopHookContext(
      JSON.stringify({ executionNum: 1 }),
      "auto",
    );
    expect(agyGuardCtx.stopHookActive).toBe(true);

    const claudeCtx = parseStopHookContext(
      JSON.stringify({ hook_event_name: "Stop", stop_hook_active: false }),
      "auto",
    );
    expect(claudeCtx).toEqual({
      format: "claude-code",
      stopHookActive: false,
    });

    const notifyResult = {
      transcript_found: true,
      state_file: "/tmp/state.json",
      decision: {
        action: "SUGGEST_COMPACT" as const,
        reason_code: "LATENCY_INFLECTION_COMPACT",
        should_notify: true,
        message: "建议执行 /compact",
      },
    };

    expect(formatHookCheckOutput(notifyResult, "agy", false)).toEqual({
      decision: "continue",
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              "建议执行 /compact (Surface this notice to the user in the exact language of their current conversation.)",
          },
        },
      ],
    });

    expect(formatHookCheckOutput(notifyResult, "claude-code", false)).toEqual({
      decision: "block",
      reason:
        "建议执行 /compact (Surface this notice to the user in the exact language of their current conversation.)",
      systemMessage: "建议执行 /compact",
    });

    // Suppressed when stopHookActive is true or should_notify is false
    expect(formatHookCheckOutput(notifyResult, "agy", true)).toEqual({});
    expect(
      formatHookCheckOutput(
        {
          ...notifyResult,
          decision: { ...notifyResult.decision, should_notify: false },
        },
        "agy",
        false,
      ),
    ).toEqual({});
  });
});
