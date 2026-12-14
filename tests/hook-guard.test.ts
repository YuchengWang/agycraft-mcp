import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateSessionLifecycle } from "../src/analyzers/session-lifecycle.js";
import {
  detectHookGuardFormat,
  formatHookGuardDecision,
  parsePreToolUsePayload,
  runHookGuard,
  runHookGuardFormatted,
} from "../src/cli/hook-guard.js";
import { main as cliMain } from "../src/index.js";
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
    expect(setupText).toContain("~/.claude/settings.json");
    expect(setupText).toContain("hook-guard --format claude-code --lang auto");
    expect(setupText).toContain("claude mcp add agycraft");
    expect(setupText).toContain("~/.codex/config.toml");
    expect(setupText).toContain("[mcp_servers.agycraft]");
  });

  it("auto-detects claude-code format and outputs hookSpecificOutput contract", async () => {
    expect(
      detectHookGuardFormat(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "ls" },
        }),
        "auto",
      ),
    ).toBe("claude-code");

    expect(
      detectHookGuardFormat(
        JSON.stringify({
          tool_name: "Read",
          tool_input: { file_path: "a.ts" },
        }),
        "auto",
      ),
    ).toBe("claude-code");

    expect(
      detectHookGuardFormat(
        JSON.stringify({
          toolCall: { name: "read_file", args: { Path: "a.ts" } },
        }),
        "auto",
      ),
    ).toBe("agy");

    // Auto-detected claude-code allow
    const allowRes = await runHookGuardFormatted({
      stateFilePath,
      brainDir: null,
      nowMs,
      lang: "en",
      format: "auto",
      stdinText: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "cc-1",
        tool_name: "Read",
        tool_input: { file_path: "src/index.ts" },
      }),
    });
    expect(allowRes.format).toBe("claude-code");
    expect(allowRes.output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });

    // Explicit --format claude-code ask (Bash sleep 30)
    const askRes = await runHookGuardFormatted({
      stateFilePath,
      brainDir: null,
      nowMs: nowMs + 1000,
      lang: "en",
      format: "claude-code",
      stdinText: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "cc-1",
        tool_name: "Bash",
        tool_input: { command: "sleep 30" },
      }),
    });
    expect(askRes.format).toBe("claude-code");
    expect(askRes.output).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
      },
    });
    if ("hookSpecificOutput" in askRes.output) {
      expect(askRes.output.hookSpecificOutput.permissionDecisionReason).toContain(
        "SHELL_SLEEP_GUARD",
      );
    }

    // Fail-Open in explicit claude-code format on malformed JSON
    const failOpenRes = await runHookGuardFormatted({
      stateFilePath,
      brainDir: null,
      nowMs: nowMs + 2000,
      format: "claude-code",
      stdinText: "{malformed json",
    });
    expect(failOpenRes.format).toBe("claude-code");
    expect(failOpenRes.output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });

    // Explicit agy format preserves {"decision":"allow"} even on claude-code payload
    expect(
      formatHookGuardDecision({ decision: "allow" }, "agy"),
    ).toEqual({ decision: "allow" });
  });

  it("detects >=3 consecutive tool errors and >=200K/400K tokens in Claude Code JSONL transcripts", async () => {
    const ccErrorsPath = join(tempDir, "cc_errors.jsonl");
    await writeFile(
      ccErrorsPath,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "fix the build" },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t1", is_error: true }],
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t2", is_error: true }],
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t3", is_error: true }],
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const errRes = await runHookGuardFormatted({
      stateFilePath,
      transcriptPath: ccErrorsPath,
      nowMs,
      lang: "en",
      format: "claude-code",
      stdinText: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
      }),
    });
    expect(errRes.decision.decision).toBe("force_ask");
    if ("hookSpecificOutput" in errRes.output) {
      expect(errRes.output.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(errRes.output.hookSpecificOutput.permissionDecisionReason).toContain(
        "CONSECUTIVE_TOOL_ERRORS",
      );
    }

    // Subagent (isSidechain: true) >=200K tokens -> ask
    const ccSubPath = join(tempDir, "cc_subagent.jsonl");
    await writeFile(
      ccSubPath,
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        message: {
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: 50_000,
            cache_read_input_tokens: 160_000,
            output_tokens: 500,
          },
        },
      }),
      "utf8",
    );
    const subRes = await runHookGuardFormatted({
      stateFilePath,
      transcriptPath: ccSubPath,
      nowMs: nowMs + 1000,
      lang: "en",
      format: "claude-code",
      stdinText: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_input: { file_path: "a.ts" },
      }),
    });
    expect(subRes.decision.decision).toBe("force_ask");
    if ("hookSpecificOutput" in subRes.output) {
      expect(subRes.output.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(subRes.output.hookSpecificOutput.permissionDecisionReason).toContain(
        "COMPACT_NOW",
      );
    }

    // Main session (!isSidechain) at 250K -> allow; at 405K -> ask
    const ccMainOkPath = join(tempDir, "cc_main_ok.jsonl");
    await writeFile(
      ccMainOkPath,
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        message: {
          usage: { input_tokens: 250_000, cache_read_input_tokens: 0 },
        },
      }),
      "utf8",
    );
    const mainOkRes = await runHookGuardFormatted({
      stateFilePath,
      transcriptPath: ccMainOkPath,
      nowMs: nowMs + 2000,
      lang: "en",
      format: "claude-code",
      stdinText: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_input: { file_path: "b.ts" },
      }),
    });
    expect(mainOkRes.output).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
      },
    });

    const ccMainCritPath = join(tempDir, "cc_main_crit.jsonl");
    await writeFile(
      ccMainCritPath,
      JSON.stringify({
        type: "assistant",
        isSidechain: false,
        message: {
          usage: {
            input_tokens: 100_000,
            cache_creation_input_tokens: 5_000,
            cache_read_input_tokens: 300_000,
          },
        },
      }),
      "utf8",
    );
    const mainCritRes = await runHookGuardFormatted({
      stateFilePath,
      transcriptPath: ccMainCritPath,
      nowMs: nowMs + 3000,
      lang: "en",
      format: "claude-code",
      stdinText: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_input: { file_path: "c.ts" },
      }),
    });
    expect(mainCritRes.decision.decision).toBe("force_ask");
    if ("hookSpecificOutput" in mainCritRes.output) {
      expect(mainCritRes.output.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(mainCritRes.output.hookSpecificOutput.permissionDecisionReason).toContain(
        "COMPACT_NOW",
      );
    }

    // Invalid --format flag sets exitCode = 1
    const origErr = console.error;
    console.error = () => {};
    try {
      process.exitCode = 0;
      await cliMain(["hook-guard", "--format", "invalid"]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = 0;
      console.error = origErr;
    }
  });

  it("warns subagents at >=150K (SUBAGENT_BUDGET_WARN) and logs hook_guard traces", async () => {
    const sub165Path = join(tempDir, "sub_165k.jsonl");
    const traceDir = join(tempDir, "traces");
    await writeFile(
      sub165Path,
      JSON.stringify({
        role: "assistant",
        usage: { input_tokens: 15_000, cache_read_tokens: 150_000, output_tokens: 250 },
      }),
      "utf8",
    );

    const warnDecision = await runHookGuard({
      stateFilePath,
      transcriptPath: sub165Path,
      traceDir,
      nowMs,
      lang: "en",
      stdinText: JSON.stringify({
        session_id: "sub-165",
        toolCall: { name: "read_file", args: { Path: "a.ts" } },
      }),
    });
    expect(warnDecision.decision).toBe("force_ask");
    if (warnDecision.decision === "force_ask") {
      expect(warnDecision.reason).toContain("SUBAGENT_BUDGET_WARN");
    }

    const { formatShanghaiDate } = await import("../src/utils/trace-logger.js");
    const traceFile = join(traceDir, `${formatShanghaiDate(nowMs)}.jsonl`);
    const rows = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stage: "hook_guard",
      is_interactive: false,
      current_input_tokens: 165_000,
      reason_code: "SUBAGENT_BUDGET_WARN",
      should_notify: true,
      guard_decision: "force_ask",
    });
    expect(rows[0]?.est_http_upload_bytes).toBeGreaterThan(0);
    expect(rows[0]?.est_http_download_bytes).toBe(1000);
  });

  it("blocks high-watermark image reads and unbounded read_file in interactive >=150K sessions", async () => {
    const stateFilePath = join(tempDir, "watchdog.json");
    const transcriptPath = join(tempDir, "main-160k.jsonl");
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ role: "user", content: "check screenshot" }),
        JSON.stringify({
          role: "assistant",
          timestamp: new Date(nowMs - 5000).toISOString(),
          usage: {
            input_tokens: 15_000,
            cache_read_tokens: 145_000,
            output_tokens: 300,
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const imgDecision = await runHookGuard({
      stateFilePath,
      transcriptPath,
      nowMs,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: "/tmp/screenshot.png" } },
      }),
    });
    expect(imgDecision.decision).toBe("force_ask");
    if (imgDecision.decision === "force_ask") {
      expect(imgDecision.reason).toContain("IMAGE_IN_MAIN_SESSION_GUARD");
    }

    const unboundedDecision = await runHookGuard({
      stateFilePath,
      transcriptPath,
      nowMs: nowMs + 1000,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: { name: "read_file", args: { Path: "/tmp/large.ts" } },
      }),
    });
    expect(unboundedDecision.decision).toBe("force_ask");
    if (unboundedDecision.decision === "force_ask") {
      expect(unboundedDecision.reason).toContain("UNBOUNDED_READ_GUARD");
    }

    const boundedDecision = await runHookGuard({
      stateFilePath,
      transcriptPath,
      nowMs: nowMs + 2000,
      lang: "en",
      stdinText: JSON.stringify({
        toolCall: {
          name: "read_file",
          args: { Path: "/tmp/large.ts", StartLine: 1, EndLine: 120 },
        },
      }),
    });
    expect(boundedDecision).toEqual({ decision: "allow" });
  });
});
