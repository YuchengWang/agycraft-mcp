import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  appendUsageRecord,
  readUsageRecords,
  resetSaltCache,
} from "../src/collectors/agy-hook.js";
import { readGeminiOtelRecords } from "../src/collectors/gemini-otel.js";
import {
  buildConversationProjectIndex,
  collectTranscriptUsageRecords,
  parseTranscriptLines,
  scanTranscriptActivity,
} from "../src/collectors/transcript-meta.js";
import { detectAuthContext } from "../src/collectors/auth-detector.js";
import { getAgyBrainDir, getAgyHistoryPath } from "../src/paths.js";

describe("Collectors", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-collectors-"));
    resetSaltCache();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("writes and reads whitelisted AGY usage records with product & time filtering", async () => {
    const logPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");

    await appendUsageRecord(
      {
        ts: "2026-11-25T00:00:00.000Z",
        product: "agy",
        model: "gemini-4-neon",
        input_tokens: 10000,
        output_tokens: 1200,
        context_used_pct: 25.4,
        tool_calls: 2,
        turn_index: 3,
      },
      { logPath, saltPath },
    );
    await appendUsageRecord(
      {
        ts: "2026-11-26T02:00:00.000Z",
        product: "gemini-cli",
        model: "gemini-3.8-flash",
        input_tokens: 3000,
        output_tokens: 500,
      },
      { logPath, saltPath },
    );

    const all = await readUsageRecords({ logPath });
    expect(all).toHaveLength(2);

    const onlyAgy = await readUsageRecords({ logPath, product: "agy" });
    expect(onlyAgy).toHaveLength(1);
    expect(onlyAgy[0]?.model).toBe("gemini-4-neon");

    const recent = await readUsageRecords({
      logPath,
      sinceMs: Date.parse("2026-11-26T00:00:00.000Z"),
    });
    expect(recent).toHaveLength(1);
    expect(recent[0]?.product).toBe("gemini-cli");
  });

  it("parses Gemini CLI OpenTelemetry outfile and skips non-LLM spans", async () => {
    const otelPath = join(tempDir, "telemetry_stats.jsonl");
    const lines = [
      JSON.stringify({ timestamp: "2026-11-26T01:00:00Z", attributes: { span: "startup" } }),
      JSON.stringify({
        timestamp: "2026-11-26T02:00:00Z",
        attributes: {
          "gen_ai.request.model": "gemini-3.8-flash",
          "gen_ai.usage.input_tokens": 8000,
          "gen_ai.usage.output_tokens": 900,
        },
      }),
    ];
    await writeFile(otelPath, lines.join("\n"), "utf8");

    const records = await readGeminiOtelRecords({ otelPath });
    expect(records).toHaveLength(1);
    expect(records[0]?.input_tokens).toBe(8000);
    expect(records[0]?.output_tokens).toBe(900);
    expect(records[0]?.product).toBe("gemini-cli");
  });

  it("detects consecutive tool failure loops and /compact events in transcript.jsonl", () => {
    const lines = [
      JSON.stringify({ role: "user" }),
      JSON.stringify({ type: "compact" }),
      JSON.stringify({ role: "tool", tool_name: "run_command", exit_code: 1 }),
      JSON.stringify({ role: "tool", tool_name: "run_command", exit_code: 1 }),
      JSON.stringify({ role: "tool", tool_name: "run_command", exit_code: 1 }),
      JSON.stringify({ role: "tool", tool_name: "run_command", exit_code: 1 }),
    ];

    const meta = parseTranscriptLines(lines, 4);
    expect(meta.has_compact_event).toBe(true);
    expect(meta.steps_since_last_compact).toBe(4);
    expect(meta.max_consecutive_tool_failures).toBe(4);
    expect(meta.consecutive_failure_tool_type).toBe("run_command");
    expect(meta.loop_detected).toBe(true);
  });

  it("scans AGY brain transcript.jsonl files for 5h/7d structural activity & estimated_5h_reset_at", async () => {
    const brainDir = join(tempDir, "brain");
    const sess1Logs = join(brainDir, "11111111-2222-3333-4444-555555555555", ".system_generated", "logs");
    const sess2Logs = join(brainDir, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", ".system_generated", "logs");
    await mkdir(sess1Logs, { recursive: true });
    await mkdir(sess2Logs, { recursive: true });

    const nowMs = Date.parse("2026-11-26T10:00:00.000Z");
    await writeFile(
      join(sess1Logs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-26T08:00:00.000Z" }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T08:00:10.000Z" }),
        JSON.stringify({ step_index: 3, type: "TOOL_CALL", tool_name: "run_command", created_at: "2026-11-26T08:00:15.000Z" }),
      ].join("\n"),
      "utf8",
    );

    // Older session (2 days ago -> in 7d, outside 5h)
    await writeFile(
      join(sess2Logs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-24T10:00:00.000Z" }),
      ].join("\n"),
      "utf8",
    );

    const activity = await scanTranscriptActivity({
      brainDir,
      nowMs,
      timezone: "Asia/Shanghai",
    });

    expect(activity.source).toBe("transcript_timestamps");
    expect(activity.window_5h.session_count).toBe(1);
    expect(activity.window_5h.turn_count).toBe(3);
    expect(activity.window_5h.tool_call_count).toBe(1);
    expect(activity.window_5h.earliest_turn_at).toBe("2026-11-26T08:00:00.000Z");
    expect(activity.window_5h.estimated_5h_reset_at).toBe("2026-11-26T13:00:00.000Z");
    expect(activity.window_7d.session_count).toBe(2);
    expect(activity.window_7d.turn_count).toBe(4);
  });

  it("supports AGYCRAFT_BRAIN_DIR and skips global brain scan under AGYCRAFT_CONFIG_DIR sandbox", async () => {
    const prevBrain = process.env.AGYCRAFT_BRAIN_DIR;
    const prevConfig = process.env.AGYCRAFT_CONFIG_DIR;

    try {
      // 1. Default behavior (neither AGYCRAFT_BRAIN_DIR nor AGYCRAFT_CONFIG_DIR set)
      delete process.env.AGYCRAFT_BRAIN_DIR;
      delete process.env.AGYCRAFT_CONFIG_DIR;
      expect(getAgyBrainDir()).toBe(join(homedir(), ".gemini", "antigravity-cli", "brain"));

      // 2. Custom AGYCRAFT_BRAIN_DIR
      const customBrainDir = join(tempDir, "custom-brain");
      const logsDir = join(customBrainDir, "sess-custom", ".system_generated", "logs");
      await mkdir(logsDir, { recursive: true });
      const recentIso = new Date().toISOString();
      await writeFile(
        join(logsDir, "transcript.jsonl"),
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: recentIso }),
        "utf8",
      );

      process.env.AGYCRAFT_BRAIN_DIR = customBrainDir;
      expect(getAgyBrainDir()).toBe(resolve(customBrainDir));
      const customRes = await scanTranscriptActivity({ timezone: "UTC" });
      expect(customRes.window_5h.session_count).toBe(1);
      expect(customRes.window_5h.turn_count).toBe(1);

      // 3. Disabled via AGYCRAFT_BRAIN_DIR=none|off|false
      for (const disabledVal of ["none", "NONE", "off", "false"]) {
        process.env.AGYCRAFT_BRAIN_DIR = disabledVal;
        expect(getAgyBrainDir()).toBeNull();
        const disabledRes = await scanTranscriptActivity({ timezone: "UTC" });
        expect(disabledRes.window_5h.session_count).toBe(0);
        expect(disabledRes.window_7d.session_count).toBe(0);
      }

      // 4. Sandbox isolation: AGYCRAFT_CONFIG_DIR set without AGYCRAFT_BRAIN_DIR skips global scan
      delete process.env.AGYCRAFT_BRAIN_DIR;
      process.env.AGYCRAFT_CONFIG_DIR = join(tempDir, "sandbox-cfg");
      expect(getAgyBrainDir()).toBeNull();
      const sandboxRes = await scanTranscriptActivity({ timezone: "UTC" });
      expect(sandboxRes.window_5h.session_count).toBe(0);
      expect(sandboxRes.window_7d.session_count).toBe(0);

      // 5. Explicit AGYCRAFT_BRAIN_DIR overrides sandbox skip
      process.env.AGYCRAFT_BRAIN_DIR = customBrainDir;
      expect(getAgyBrainDir()).toBe(resolve(customBrainDir));
      const overrideRes = await scanTranscriptActivity({ timezone: "UTC" });
      expect(overrideRes.window_5h.session_count).toBe(1);
    } finally {
      if (prevBrain === undefined) delete process.env.AGYCRAFT_BRAIN_DIR;
      else process.env.AGYCRAFT_BRAIN_DIR = prevBrain;
      if (prevConfig === undefined) delete process.env.AGYCRAFT_CONFIG_DIR;
      else process.env.AGYCRAFT_CONFIG_DIR = prevConfig;
    }
  });

  it("preserves distinct non-hex session_hash values without collapsing to default-session", async () => {
    const usageLogPath = join(tempDir, "multi-session-usage.jsonl");
    const ts = new Date().toISOString();
    await writeFile(
      usageLogPath,
      [
        JSON.stringify({ ts, product: "agy", session_hash: "sess_snowball1", model: "gemini-4-neon", input_tokens: 5000, output_tokens: 500 }),
        JSON.stringify({ ts, product: "agy", session_hash: "sess_mismatch1", model: "gemini-4-neon", input_tokens: 1500, output_tokens: 100 }),
        JSON.stringify({ ts, product: "agy", session_hash: "sess_think1", model: "gemini-4-neon", input_tokens: 6000, output_tokens: 2000 }),
      ].join("\n"),
      "utf8",
    );

    const records = await readUsageRecords({ logPath: usageLogPath });
    expect(records).toHaveLength(3);
    const uniqueHashes = new Set(records.map((r) => r.session_hash));
    expect(uniqueHashes.size).toBe(3);
    for (const h of uniqueHashes) {
      expect(h).toMatch(/^[a-f0-9]{12}$/);
    }
  });

  it("getAgyHistoryPath respects AGYCRAFT_CONFIG_DIR sandbox isolation and AGYCRAFT_HISTORY_PATH override", () => {
    const prevConfig = process.env.AGYCRAFT_CONFIG_DIR;
    const prevHistory = process.env.AGYCRAFT_HISTORY_PATH;
    try {
      process.env.AGYCRAFT_CONFIG_DIR = tempDir;
      delete process.env.AGYCRAFT_HISTORY_PATH;
      expect(getAgyHistoryPath()).toBeNull();

      const customHist = join(tempDir, "custom-history.jsonl");
      process.env.AGYCRAFT_HISTORY_PATH = customHist;
      expect(getAgyHistoryPath()).toBe(resolve(customHist));

      process.env.AGYCRAFT_HISTORY_PATH = "none";
      expect(getAgyHistoryPath()).toBeNull();
    } finally {
      if (prevHistory === undefined) delete process.env.AGYCRAFT_HISTORY_PATH;
      else process.env.AGYCRAFT_HISTORY_PATH = prevHistory;
      if (prevConfig === undefined) delete process.env.AGYCRAFT_CONFIG_DIR;
      else process.env.AGYCRAFT_CONFIG_DIR = prevConfig;
    }
  });

  it("collectTranscriptUsageRecords extracts real PLANNER_RESPONSE tokens/models and attributes project_hash", async () => {
    const brainDir = join(tempDir, "brain");
    const historyPath = join(tempDir, "history.jsonl");
    const salt = "test-salt-for-transcripts";

    const projSession = "11111111-aaaa-bbbb-cccc-111111111111";
    const subagentSession = "22222222-dddd-eeee-ffff-222222222222";
    await mkdir(join(brainDir, projSession, ".system_generated", "logs"), { recursive: true });
    await mkdir(join(brainDir, subagentSession, ".system_generated", "logs"), { recursive: true });

    await writeFile(
      historyPath,
      JSON.stringify({
        display: "ignored prompt",
        timestamp: 1764140000000,
        workspace: "/tmp/project-alpha",
        conversationId: projSession,
      }),
      "utf8",
    );

    const nowMs = Date.parse("2026-11-26T10:00:00.000Z");
    await writeFile(
      join(brainDir, projSession, ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-11-26T09:00:00.000Z",
          content: "SECRET_PROMPT",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T09:01:00.000Z",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 15000,
          cache_read_tokens: 4000,
          output_tokens: 350,
          content: "SECRET_RESPONSE",
        }),
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(brainDir, subagentSession, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T09:05:00.000Z",
        model: "gemini-3.8-flash",
        input_tokens: 2000,
        cache_read_tokens: 0,
        output_tokens: 120,
      }),
      "utf8",
    );

    const index = await buildConversationProjectIndex(historyPath, salt);
    expect(index.size).toBe(1);

    const collected = await collectTranscriptUsageRecords({
      brainDir,
      historyPath,
      salt,
      nowMs,
      authMode: "google_oauth",
    });

    expect(collected.records).toHaveLength(2);
    expect(collected.attributed_session_count).toBe(1);
    expect(collected.unattributed_session_count).toBe(1);

    const projRecord = collected.records.find((r) => r.model === "gemini-4-hydrogen-medium");
    expect(projRecord?.input_tokens).toBe(15000);
    expect(projRecord?.cache_read_tokens).toBe(4000);
    expect(projRecord?.thinking_tokens).toBe(0);
    expect(projRecord?.output_tokens).toBe(350);
    expect(projRecord?.project_hash).toBe(index.get(projSession));
    expect(projRecord?.auth_mode).toBe("google_oauth");

    const subRecord = collected.records.find((r) => r.model === "gemini-3.8-flash");
    expect(subRecord?.project_hash).toBeNull();
  });

  it("detectAuthContext identifies settings.json selectedType, AGY gcp key, and mixed auth", async () => {
    const geminiDir = join(tempDir, ".gemini");
    const agyDir = join(geminiDir, "antigravity-cli");
    await mkdir(agyDir, { recursive: true });

    await writeFile(
      join(geminiDir, "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      "utf8",
    );
    await writeFile(
      join(agyDir, "settings.json"),
      JSON.stringify({ gcp: { project: "masked" } }),
      "utf8",
    );

    const mixed = await detectAuthContext({ homeDir: tempDir, env: {} });
    expect(mixed.active_auth_mode).toBe("google_oauth");
    expect(mixed.detected_modes).toEqual(["google_oauth", "gcp_adc"]);
    expect(mixed.has_mixed_auth).toBe(true);
    expect(mixed.isolation_note).toContain("Mixed auth contexts detected");
  });

  it("parses AGY USER_INPUT, PLANNER_RESPONSE, USER_EXPLICIT, and tool_calls arrays without reading prompts/args", () => {
    const meta = parseTranscriptLines([
      JSON.stringify({
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "SECRET_PROMPT_NEVER_READ",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        text: "SECRET_RESPONSE_NEVER_READ",
        tool_calls: [
          { name: "read_file", arguments: { path: "/secret/a" }, status: "ok" },
          { name: "run_command", arguments: { cmd: "secret" }, status: "error" },
        ],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "run_command", arguments: { cmd: "secret2" }, is_error: true },
        ],
      }),
    ]);

    expect(meta.total_steps).toBe(3);
    expect(meta.user_turns).toBe(1);
    expect(meta.assistant_turns).toBe(2);
    expect(meta.tool_call_count).toBe(3);
    expect(meta.tool_error_count).toBe(2);
    expect(meta.max_consecutive_tool_failures).toBe(2);
    expect(meta.consecutive_failure_tool_type).toBe("run_command");
    expect(JSON.stringify(meta)).not.toContain("SECRET_PROMPT");
    expect(JSON.stringify(meta)).not.toContain("/secret/a");
  });
});
