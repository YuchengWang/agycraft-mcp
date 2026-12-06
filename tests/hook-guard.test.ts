import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateSessionLifecycle } from "../src/analyzers/session-lifecycle.js";
import { parsePreToolUsePayload, runHookGuard } from "../src/cli/hook-guard.js";
import { buildSetupInstructions } from "../src/cli/setup.js";

describe("hook-guard PreToolUse circuit breaker", () => {
  let tempDir: string;
  let stateFilePath: string;
  const nowMs = 1_760_000_000_000;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-hook-guard-"));
    stateFilePath = join(tempDir, "inflight_watchdog.json");
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("fails open on empty, malformed, or missing-transcript inputs", async () => {
    expect(
      await runHookGuard({
        stdinText: "",
        stateFilePath,
        brainDir: null,
        nowMs,
      }),
    ).toEqual({ decision: "allow" });

    expect(
      await runHookGuard({
        stdinText: "{bad json",
        stateFilePath,
        brainDir: null,
        nowMs,
      }),
    ).toEqual({ decision: "allow" });

    await writeFile(stateFilePath, "{corrupt state", "utf8");
    expect(
      await runHookGuard({
        stdinText: JSON.stringify({ toolCall: { name: "read_file", args: { Path: "a.ts" } } }),
        stateFilePath,
        transcriptPath: join(tempDir, "missing.jsonl"),
        nowMs,
      }),
    ).toEqual({ decision: "allow" });
  });

  it("parses both toolCall and top-level tool_name/tool_input shapes", () => {
    const a = parsePreToolUsePayload(
      JSON.stringify({
        session_id: "sess-1",
        toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
      }),
    );
    expect(a?.toolName).toBe("run_command");
    expect(a?.args.CommandLine).toBe("echo hi");
    expect(a?.sessionKey).not.toBe("sess-1");

    const b = parsePreToolUsePayload(
      JSON.stringify({
        tool_name: "manage_task",
        tool_input: { Action: "list" },
      }),
    );
    expect(b?.toolName).toBe("manage_task");
    expect(b?.args.Action).toBe("list");
    expect(b?.sessionKey).toBe("default");
  });

  it("triggers POLLING_LOOP_GUARD after >=3 consecutive polling or identical calls and expires >10m entries", async () => {
    const baseOpts = { stateFilePath, brainDir: null };

    // 1st and 2nd polling calls -> allow
    expect(
      await runHookGuard({
        ...baseOpts,
        stdinText: JSON.stringify({
          session_id: "s1",
          toolCall: { name: "manage_task", args: { Action: "list" } },
        }),
        nowMs,
      }),
    ).toEqual({ decision: "allow" });

    expect(
      await runHookGuard({
        ...baseOpts,
        stdinText: JSON.stringify({
          session_id: "s1",
          toolCall: { name: "task_status", args: { id: "t1" } },
        }),
        nowMs: nowMs + 1000,
      }),
    ).toEqual({ decision: "allow" });

    // 3rd consecutive polling tool -> force_ask
    const third = await runHookGuard({
      ...baseOpts,
      stdinText: JSON.stringify({
        session_id: "s1",
        toolCall: { name: "list_tasks", args: {} },
      }),
      nowMs: nowMs + 2000,
      lang: "en",
    });
    expect(third.decision).toBe("force_ask");
    if (third.decision === "force_ask") {
      expect(third.reason).toContain("POLLING_LOOP_GUARD");
    }

    // Identical non-polling tool calls >=3 times in a row -> force_ask
    const identicalPayload = JSON.stringify({
      session_id: "s2",
      tool_name: "read_file",
      tool_input: { Path: "/secret/path/token.txt", secret: "sk-123456" },
    });
    expect(await runHookGuard({ ...baseOpts, stdinText: identicalPayload, nowMs })).toEqual({
      decision: "allow",
    });
    expect(
      await runHookGuard({ ...baseOpts, stdinText: identicalPayload, nowMs: nowMs + 1000 }),
    ).toEqual({ decision: "allow" });
    const thirdIdentical = await runHookGuard({
      ...baseOpts,
      stdinText: identicalPayload,
      nowMs: nowMs + 2000,
      lang: "en",
    });
    expect(thirdIdentical.decision).toBe("force_ask");

    // Privacy check: raw paths and secrets must NOT appear in inflight_watchdog.json
    const rawState = await readFile(stateFilePath, "utf8");
    expect(rawState).not.toContain("/secret/path/token.txt");
    expect(rawState).not.toContain("sk-123456");

    // After >10 minutes, stale entries expire -> allow again
    expect(
      await runHookGuard({
        ...baseOpts,
        stdinText: identicalPayload,
        nowMs: nowMs + 11 * 60 * 1000,
      }),
    ).toEqual({ decision: "allow" });
  });

  it("blocks shell sleep timers and async run_command missing NotificationTimeoutSeconds", async () => {
    const sleepDecision = await runHookGuard({
      stateFilePath,
      brainDir: null,
      nowMs,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: {
          name: "run_command",
          args: { CommandLine: "sleep 30 && echo done" },
        },
      }),
    });
    expect(sleepDecision.decision).toBe("force_ask");
    if (sleepDecision.decision === "force_ask") {
      expect(sleepDecision.reason).toContain("schedule");
    }

    // Short sleep 1s is allowed
    expect(
      await runHookGuard({
        stateFilePath,
        brainDir: null,
        nowMs: nowMs + 1000,
        stdinText: JSON.stringify({
          toolCall: {
            name: "run_command",
            args: { CommandLine: "sleep 1 && echo ok" },
          },
        }),
      }),
    ).toEqual({ decision: "allow" });

    // Async WaitMsBeforeAsync without NotificationTimeoutSeconds -> force_ask
    const asyncMissing = await runHookGuard({
      stateFilePath,
      brainDir: null,
      nowMs: nowMs + 2000,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: {
          name: "run_command",
          args: { CommandLine: "pnpm build", WaitMsBeforeAsync: 500 },
        },
      }),
    });
    expect(asyncMissing.decision).toBe("force_ask");
    if (asyncMissing.decision === "force_ask") {
      expect(asyncMissing.reason).toContain("NotificationTimeoutSeconds");
    }

    // Async with NotificationTimeoutSeconds -> allow
    expect(
      await runHookGuard({
        stateFilePath,
        brainDir: null,
        nowMs: nowMs + 3000,
        stdinText: JSON.stringify({
          toolCall: {
            name: "run_command",
            args: {
              CommandLine: "pnpm build",
              WaitMsBeforeAsync: 500,
              NotificationTimeoutSeconds: 120,
            },
          },
        }),
      }),
    ).toEqual({ decision: "allow" });
  });

  it("detects >=3 consecutive trailing tool errors in O(1) tail of large transcripts", async () => {
    const transcriptPath = join(tempDir, "large_errors.jsonl");
    const padding = Array.from({ length: 350 }, (_, i) =>
      JSON.stringify({
        step_index: i + 1,
        type: "tool_result",
        status: "ok",
        padding: "p".repeat(150),
      }),
    );
    const errorLines = [
      JSON.stringify({ type: "tool_result", is_error: true, error: "ENOENT" }),
      JSON.stringify({ type: "tool_result", exit_code: 1 }),
      JSON.stringify({ type: "tool_result", status: "failed" }),
    ];
    await writeFile(transcriptPath, [...padding, ...errorLines].join("\n"), "utf8");

    const decision = await runHookGuard({
      stateFilePath,
      transcriptPath,
      nowMs,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: "foo.ts" } },
      }),
    });
    expect(decision.decision).toBe("force_ask");
    if (decision.decision === "force_ask") {
      expect(decision.reason).toContain("CONSECUTIVE_TOOL_ERRORS");
    }

    // Adding a successful tool_result resets trailing consecutive errors
    await writeFile(
      transcriptPath,
      [
        ...padding,
        ...errorLines,
        JSON.stringify({ type: "tool_result", status: "ok", is_error: false }),
      ].join("\n"),
      "utf8",
    );
    expect(
      await runHookGuard({
        stateFilePath,
        transcriptPath,
        nowMs: nowMs + 1000,
        stdinText: JSON.stringify({
          toolCall: { name: "read_file", args: { Path: "bar.ts" } },
        }),
      }),
    ).toEqual({ decision: "allow" });
  });

  it("surfaces >=150K warnings and >=200K critical threshold for non-interactive subagents", async () => {
    const sub160k = evaluateSessionLifecycle(
      {
        session_hash: "sub160",
        is_interactive: false,
        planner_turns_since_compact: 12,
        current_input_tokens: 160_000,
        recent_cache_hit_pct: 92,
        idle_gap_sec: 10,
        recent_429_count: 0,
        recent_overflow_count: 0,
        model_context_limit: 512_000,
      },
      undefined,
      { nowMs, locale: "en" },
    );
    expect(sub160k.decision.action).toBe("SUGGEST_COMPACT");
    expect(sub160k.decision.should_notify).toBe(true);

    const sub210k = evaluateSessionLifecycle(
      {
        session_hash: "sub210",
        is_interactive: false,
        planner_turns_since_compact: 20,
        current_input_tokens: 210_000,
        recent_cache_hit_pct: 92,
        idle_gap_sec: 10,
        recent_429_count: 0,
        recent_overflow_count: 0,
        model_context_limit: 512_000,
      },
      undefined,
      { nowMs, locale: "en" },
    );
    expect(sub210k.decision.action).toBe("URGENT_ROTATE");
    expect(sub210k.decision.should_notify).toBe(true);
    expect(sub210k.decision.subagent_anomaly).toBe(true);

    // hook-guard blocks subagent >=200K
    const subTranscript = join(tempDir, "subagent.jsonl");
    await writeFile(
      subTranscript,
      JSON.stringify({
        role: "assistant",
        usage: { input_tokens: 205_000, cache_read_tokens: 0 },
      }),
      "utf8",
    );
    const subDecision = await runHookGuard({
      stateFilePath,
      transcriptPath: subTranscript,
      nowMs,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: "x.ts" } },
      }),
    });
    expect(subDecision.decision).toBe("force_ask");
    if (subDecision.decision === "force_ask") {
      expect(subDecision.reason).toContain("COMPACT_NOW");
    }

    // hook-guard blocks interactive main session >=400K
    const mainTranscript = join(tempDir, "main.jsonl");
    await writeFile(
      mainTranscript,
      [
        JSON.stringify({ role: "user", type: "USER_INPUT" }),
        JSON.stringify({
          role: "assistant",
          usage: { input_tokens: 410_000, cache_read_tokens: 0 },
        }),
      ].join("\n"),
      "utf8",
    );
    const mainDecision = await runHookGuard({
      stateFilePath,
      transcriptPath: mainTranscript,
      nowMs: nowMs + 1000,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: "y.ts" } },
      }),
    });
    expect(mainDecision.decision).toBe("force_ask");
    if (mainDecision.decision === "force_ask") {
      expect(mainDecision.reason).toContain("COMPACT_NOW");
    }
  });

  it("includes PreToolUse hook-guard snippet in setup instructions", () => {
    const setupText = buildSetupInstructions();
    expect(setupText).toContain("PreToolUse");
    expect(setupText).toContain("hook-guard");
  });
});
