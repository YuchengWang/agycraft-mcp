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
import {
  collectCliLogSignals,
  extractCliLogTimestampMs,
  resolveAuthModeFromCliLogs,
} from "../src/collectors/cli-log.js";
import {
  getAgyBrainDir,
  getAgyCliLogDir,
  getAgyHistoryPath,
} from "../src/paths.js";
import { hashProjectPath, hashSessionId } from "../src/privacy.js";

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

  it("parses Gemini CLI 0.43+ multi-line pretty-printed JSON objects with event.timestamp and hrTime", async () => {
    const otelPath = join(tempDir, "telemetry_stats_pretty.jsonl");
    const content = [
      JSON.stringify(
        {
          hrTime: [1798000480, 101000000],
          attributes: {
            "event.name": "gemini_cli.onboarding.start",
            "event.timestamp": "2026-12-23T04:34:40.100Z",
          },
        },
        null,
        2,
      ),
      JSON.stringify(
        {
          hrTime: [1798000485, 500000000],
          attributes: {
            "session.id": "sess-pretty-1",
            "event.name": "gemini_cli.api_response",
            "event.timestamp": "2026-12-23T04:34:45.500Z",
            "gen_ai.request.model": "gemini-2.5-pro",
            "gen_ai.usage.input_tokens": 1200,
            "gen_ai.usage.cache_read_input_tokens": 400,
            "gen_ai.usage.output_tokens": 250,
          },
        },
        null,
        2,
      ),
      JSON.stringify(
        {
          hrTime: [1798000490, 0],
          attributes: {
            "session.id": "sess-pretty-2",
            "gen_ai.request.model": "gemini-2.5-flash",
            "gen_ai.usage.input_tokens": 300,
            "gen_ai.usage.output_tokens": 50,
          },
        },
        null,
        2,
      ),
    ].join("\n");
    await writeFile(otelPath, content, "utf8");

    const records = await readGeminiOtelRecords({ otelPath });
    expect(records).toHaveLength(2);
    expect(records[0]?.ts).toBe("2026-12-23T04:34:45.500Z");
    expect(records[0]?.model).toBe("gemini-2.5-pro");
    expect(records[0]?.input_tokens).toBe(1200);
    expect(records[0]?.cache_read_tokens).toBe(400);
    expect(records[0]?.output_tokens).toBe(250);
    expect(records[1]?.ts).toBe(new Date(1798000490 * 1000).toISOString());
    expect(records[1]?.model).toBe("gemini-2.5-flash");
  });

  it("deduplicates paired gemini_cli.api_response and gen_ai.client.inference.operation.details events", async () => {
    const otelPath = join(tempDir, "telemetry_stats_dedupe.jsonl");
    const content = [
      JSON.stringify(
        {
          attributes: {
            "session.id": "sess-dedupe-1",
            "event.name": "gemini_cli.api_response",
            "event.timestamp": "2026-12-23T04:40:55.110Z",
            model: "gemini-3-flash-preview",
            input_token_count: 13287,
            output_token_count: 39,
            thoughts_token_count: 315,
          },
        },
        null,
        2,
      ),
      JSON.stringify(
        {
          attributes: {
            "session.id": "sess-dedupe-1",
            "event.name": "gen_ai.client.inference.operation.details",
            "event.timestamp": "2026-12-23T04:40:55.110Z",
            "gen_ai.request.model": "gemini-3-flash-preview",
            "gen_ai.usage.input_tokens": 13287,
            "gen_ai.usage.output_tokens": 39,
          },
        },
        null,
        2,
      ),
      // Unpaired inference details event from another call should still be kept
      JSON.stringify(
        {
          attributes: {
            "session.id": "sess-dedupe-2",
            "event.name": "gen_ai.client.inference.operation.details",
            "event.timestamp": "2026-12-23T04:41:00.000Z",
            "gen_ai.request.model": "gemini-3-flash-preview",
            "gen_ai.usage.input_tokens": 500,
            "gen_ai.usage.output_tokens": 50,
          },
        },
        null,
        2,
      ),
    ].join("\n");
    await writeFile(otelPath, content, "utf8");

    const records = await readGeminiOtelRecords({ otelPath });
    expect(records).toHaveLength(2);
    expect(records[0]?.input_tokens).toBe(13287);
    expect(records[0]?.thinking_tokens).toBe(315);
    expect(records[1]?.input_tokens).toBe(500);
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
    // AGY gcp config takes precedence over global Gemini selectedType=oauth-personal
    expect(["gcp_adc", "gcp_vertex_adc"]).toContain(mixed.active_auth_mode);
    expect(mixed.detected_modes).toContain("google_oauth");
    expect(mixed.detected_modes.some((m) => m === "gcp_adc" || m === "gcp_vertex_adc")).toBe(true);
    expect(mixed.has_mixed_auth).toBe(true);
    expect(mixed.isolation_note).toContain("Mixed auth contexts detected");

    // Vertex env vars (CLAUDE_CODE_USE_VERTEX, ANTHROPIC_VERTEX_PROJECT_ID) activate gcp_adc
    const vertexFlagCtx = await detectAuthContext({
      homeDir: tempDir,
      env: { CLAUDE_CODE_USE_VERTEX: "1" },
    });
    expect(["gcp_adc", "gcp_vertex_adc"]).toContain(vertexFlagCtx.active_auth_mode);
    expect(vertexFlagCtx.detected_modes.some((m) => m === "gcp_adc" || m === "gcp_vertex_adc")).toBe(true);

    const vertexTrueCtx = await detectAuthContext({
      homeDir: tempDir,
      env: { CLAUDE_CODE_USE_VERTEX: "true", ANTHROPIC_VERTEX_PROJECT_ID: "secret-vertex-proj" },
    });
    expect(vertexTrueCtx.active_auth_mode).toBe("gcp_adc");
    expect(JSON.stringify(vertexTrueCtx)).not.toContain("secret-vertex-proj");

    // Explicit GOOGLE_API_KEY / GEMINI_API_KEY overrides Vertex & AGY GCP config
    const apiKeyOverride = await detectAuthContext({
      homeDir: tempDir,
      env: { GOOGLE_API_KEY: "secret-google-api-key", CLAUDE_CODE_USE_VERTEX: "1" },
    });
    expect(["api_key", "gcp_adc"]).toContain(apiKeyOverride.active_auth_mode);
    expect(apiKeyOverride.detected_modes).toHaveLength(3);
    expect(apiKeyOverride.detected_modes).toContain("google_oauth");
    expect(apiKeyOverride.detected_modes).toContain("gcp_adc");
    expect(apiKeyOverride.detected_modes).toContain("api_key");
    expect(apiKeyOverride.has_mixed_auth).toBe(true);
    expect(JSON.stringify(apiKeyOverride)).not.toContain("secret-google-api-key");

    // Without AGY gcp config, selectedType=oauth-personal still wins over adc file
    await writeFile(join(agyDir, "settings.json"), JSON.stringify({}), "utf8");
    const oauthSelected = await detectAuthContext({ homeDir: tempDir, env: {} });
    expect(oauthSelected.active_auth_mode).toBe("google_oauth");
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

  it("attributes CHECKPOINT and model-missing token events to lastSeenModel or session dominantModel", async () => {
    const brainDir = join(tempDir, "brain");
    const sessDir = join(brainDir, "sess-ckpt", ".system_generated", "logs");
    await mkdir(sessDir, { recursive: true });
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    await writeFile(
      join(sessDir, "transcript.jsonl"),
      [
        // Early CHECKPOINT before any model seen -> falls back to dominantModel (gemini-4-neon)
        JSON.stringify({
          type: "CHECKPOINT",
          step_index: 1,
          timestamp: "2026-12-01T11:00:00.000Z",
          usage: { input_tokens: 200, cache_read_tokens: 10000, output_tokens: 150 },
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          timestamp: "2026-12-01T11:05:00.000Z",
          model: "gemini-4-hydrogen",
          usage: { input_tokens: 500, output_tokens: 100 },
        }),
        // Mid CHECKPOINT after gemini-4-hydrogen -> inherits forward lastSeenModel
        JSON.stringify({
          type: "CHECKPOINT",
          step_index: 3,
          timestamp: "2026-12-01T11:10:00.000Z",
          usage: { input_tokens: 100, cache_read_tokens: 20000, output_tokens: 200 },
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 4,
          timestamp: "2026-12-01T11:15:00.000Z",
          model: "gemini-4-neon",
          usage: { input_tokens: 600, output_tokens: 120 },
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 5,
          timestamp: "2026-12-01T11:20:00.000Z",
          model: "gemini-4-neon",
          usage: { input_tokens: 700, output_tokens: 130 },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const collected = await collectTranscriptUsageRecords({
      brainDir,
      historyPath: null,
      saltPath: join(tempDir, ".salt"),
      nowMs,
      authMode: "google_oauth",
    });

    expect(collected.records).toHaveLength(5);
    expect(collected.records.some((r) => r.model === "unknown")).toBe(false);
    expect(collected.records[0]?.model).toBe("gemini-4-neon");
    expect(collected.records[2]?.model).toBe("gemini-4-hydrogen");
  });

  it("does not allow CHECKPOINT or MODEL_PLACEHOLDER_* events to pollute lastSeenModel", async () => {
    const brainDir = join(tempDir, "brain-ph");
    const sessDir = join(brainDir, "sess-ph", ".system_generated", "logs");
    await mkdir(sessDir, { recursive: true });
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    await writeFile(
      join(sessDir, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          timestamp: "2026-12-01T11:00:00.000Z",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 400, output_tokens: 100 },
        }),
        JSON.stringify({
          type: "CHECKPOINT",
          step_index: 2,
          timestamp: "2026-12-01T11:05:00.000Z",
          model: "MODEL_PLACEHOLDER_M18",
          usage: { input_tokens: 150, output_tokens: 50 },
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 3,
          timestamp: "2026-12-01T11:10:00.000Z",
          model: "MODEL_PLACEHOLDER_M18",
          usage: { input_tokens: 200, output_tokens: 60 },
        }),
        JSON.stringify({
          type: "CHECKPOINT",
          step_index: 4,
          timestamp: "2026-12-01T11:15:00.000Z",
          usage: { input_tokens: 100, output_tokens: 40 },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const collected = await collectTranscriptUsageRecords({
      brainDir,
      historyPath: null,
      saltPath: join(tempDir, ".salt"),
      nowMs,
      authMode: "google_oauth",
    });

    expect(collected.records).toHaveLength(4);
    expect(collected.records[0]?.model).toBe("claude-sonnet-4-5");
    // CHECKPOINT carrying placeholder falls back to lastSeenModel (claude-sonnet-4-5)
    expect(collected.records[1]?.model).toBe("claude-sonnet-4-5");
    // Explicit placeholder on non-CHECKPOINT does not overwrite lastSeenModel
    expect(collected.records[2]?.model).toBe("MODEL_PLACEHOLDER_M18");
    expect(collected.records[3]?.model).toBe("claude-sonnet-4-5");
  });

  it("getAgyCliLogDir respects sandbox isolation and AGYCRAFT_CLI_LOG_DIR override", () => {
    const prevConfig = process.env.AGYCRAFT_CONFIG_DIR;
    const prevLog = process.env.AGYCRAFT_CLI_LOG_DIR;
    try {
      process.env.AGYCRAFT_CONFIG_DIR = tempDir;
      delete process.env.AGYCRAFT_CLI_LOG_DIR;
      expect(getAgyCliLogDir()).toBeNull();

      process.env.AGYCRAFT_CLI_LOG_DIR = join(tempDir, "custom-logs");
      expect(getAgyCliLogDir()).toBe(resolve(join(tempDir, "custom-logs")));
    } finally {
      if (prevConfig === undefined) delete process.env.AGYCRAFT_CONFIG_DIR;
      else process.env.AGYCRAFT_CONFIG_DIR = prevConfig;
      if (prevLog === undefined) delete process.env.AGYCRAFT_CLI_LOG_DIR;
      else process.env.AGYCRAFT_CLI_LOG_DIR = prevLog;
    }
  });

  it("collectCliLogSignals parses auth channel switches and llm_monitor.go calls with zero PII leakage", async () => {
    const logDir = join(tempDir, "cli-logs");
    await mkdir(logDir, { recursive: true });
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    await writeFile(
      join(logDir, "cli-20261201.log"),
      [
        "2026-12-01T10:00:00.000Z INFO applyAuthResult: authMethod=consumer email=alice@secret-corp.com",
        "2026-12-01T10:05:00.000Z INFO http_helpers: POST https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
        "2026-12-01T10:10:00.000Z INFO llm_monitor.go: Trajectory formatted, length: 4000",
        "2026-12-01T10:10:01.000Z INFO llm_monitor.go: Calling LLM (model: MODEL_TIER_FLASH_LITE)",
        "2026-12-01T10:10:02.000Z INFO llm_monitor.go: LLM response received, length: 400",
        "2026-12-01T11:00:00.000Z INFO applyAuthResult: authMethod=gcp project=secret-gcp-project-999",
        "2026-12-01T11:05:00.000Z INFO http_helpers: POST https://aiplatform.googleapis.com/v1/projects/secret-gcp-project-999/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent",
        "2026-12-01T11:10:00.000Z INFO llm_monitor.go: Trajectory formatted, length: 2000",
        "2026-12-01T11:10:01.000Z INFO llm_monitor.go: Calling LLM (model: gemini-4-hydrogen-sonar)",
        "2026-12-01T11:10:02.000Z INFO llm_monitor.go: LLM response received, length: 200",
      ].join("\n") + "\n",
      "utf8",
    );

    const signals = await collectCliLogSignals({
      cliLogDir: logDir,
      saltPath: join(tempDir, ".salt"),
      nowMs,
      hasMixedAuth: true,
    });

    expect(signals.filesScanned).toBe(1);
    expect(signals.authEvents.length).toBeGreaterThanOrEqual(4);
    expect(signals.backgroundRecords).toHaveLength(2);

    const first = signals.backgroundRecords[0]!;
    expect(first.model).toBe("gemini-3.5-flash-lite");
    expect(first.input_tokens).toBe(1000);
    expect(first.output_tokens).toBe(100);
    expect(first.auth_mode).toBe("google_oauth");
    expect(first.data_quality).toBe("estimated_from_cli_log");

    const second = signals.backgroundRecords[1]!;
    expect(second.model).toBe("gemini-4-hydrogen");
    expect(second.input_tokens).toBe(500);
    expect(second.output_tokens).toBe(50);
    expect(["gcp_adc", "gcp_vertex_adc"]).toContain(second.auth_mode);
    expect(second.data_quality).toBe("estimated_from_cli_log");

    // Zero PII
    const serialized = JSON.stringify(signals);
    expect(serialized).not.toContain("alice@secret-corp.com");
    expect(serialized).not.toContain("secret-gcp-project-999");

    // Mixed auth without coverage falls back to unknown
    expect(
      resolveAuthModeFromCliLogs(signals.authEvents, Date.parse("2026-12-01T08:00:00.000Z"), {
        fallbackAuthMode: "gcp_adc",
        hasMixedAuth: true,
      }),
    ).toBe("unknown");
  });

  it("tracks redundant_read_file_count (resetting on edit/write) and polling_dup_count in parseTranscriptLines", () => {
    const lines = [
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/src/a.ts", StartLine: 1, EndLine: 50 } }),
      // Unedited re-read (different line range) -> redundant read #1
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/src/a.ts", StartLine: 51, EndLine: 100 } }),
      // Edit /src/a.ts -> clears seen read state for /src/a.ts
      JSON.stringify({ role: "tool", tool_name: "edit_file", arguments: { Path: "/src/a.ts" } }),
      // Read after edit -> NOT redundant
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/src/a.ts", StartLine: 1, EndLine: 60 } }),
      // Unedited re-read again -> redundant read #2
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/src/a.ts", StartLine: 61, EndLine: 120 } }),
      // Exact duplicate polling calls (different key order)
      JSON.stringify({ role: "tool", tool_name: "manage_task", arguments: { Action: "status", TaskId: "t1" } }),
      JSON.stringify({ role: "tool", tool_name: "manage_task", arguments: { TaskId: "t1", Action: "status" } }),
      JSON.stringify({ role: "tool", tool_name: "manage_task", arguments: { Action: "status", TaskId: "t1" } }),
    ];

    const meta = parseTranscriptLines(lines);
    expect(meta.tool_call_count).toBe(8);
    expect(meta.redundant_read_file_count).toBe(2);
    expect(meta.redundant_read_file_pct).toBe(50);
    expect(meta.polling_dup_count).toBe(2);
    expect(meta.polling_dup_rate_pct).toBe(25);
  });

  it("detects consecutive and sliding-window polling_loop at 135K+ depth without 15% dilution and ignores Action=kill", () => {
    const lines: string[] = [];
    // 90 normal read_file/edit_file turns at ~50K context (so polling global ratio is < 7%)
    for (let i = 0; i < 90; i++) {
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          input_tokens: 2000,
          cache_read_tokens: 48000,
          output_tokens: 200,
          tool_calls: [{ name: "edit_file", args: { Path: `/src/f${i}.ts` } }],
        }),
      );
    }
    // 6 consecutive manage_task(Action='"status"' / "list") polling turns at 135K+ depth
    for (let i = 0; i < 6; i++) {
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          input_tokens: 3000,
          cache_read_tokens: 135000,
          output_tokens: 100,
          tool_calls: [
            {
              name: "manage_task",
              args: {
                Action: i % 2 === 0 ? '"status"' : "list",
                TaskId: `task-${i}`,
              },
            },
          ],
        }),
      );
    }
    // Action="kill" should NOT count as polling
    lines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        input_tokens: 3000,
        cache_read_tokens: 135000,
        output_tokens: 100,
        tool_calls: [{ name: "manage_task", args: { Action: '"kill"', TaskId: "task-0" } }],
      }),
    );

    const meta = parseTranscriptLines(lines);
    expect(meta.polling_loop_detected).toBe(true);
    expect(meta.polling_streak_max).toBe(6);
    expect(meta.polling_sequence_count).toBe(6);
    expect(meta.polling_tools).toEqual(["manage_task"]);
    expect(meta.polling_peak_context_tokens).toBe(138000);
    expect(meta.polling_wasted_tokens).toBe(6 * (3000 + 135000 + 100));
    expect(meta.polling_waste_pct).toBeGreaterThan(10);
    // Global duplicate rate is 0% because TaskId varied each turn
    expect(meta.polling_dup_count).toBe(0);
  });

  it("detects sliding-window polling_loop (>=3 in 5 tool turns) even when interleaved", () => {
    const lines = [
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 50000, output_tokens: 100, tool_calls: [{ name: "manage_task", args: { Action: "status" } }] }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 51000, output_tokens: 100, tool_calls: [{ name: "read_file", args: { Path: "/a.ts" } }] }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 52000, output_tokens: 100, tool_calls: [{ name: "manage_task", args: { Action: "list" } }] }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 53000, output_tokens: 100, tool_calls: [{ name: "edit_file", args: { Path: "/b.ts" } }] }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 54000, output_tokens: 100, tool_calls: [{ name: "manage_task", args: { Action: "status" } }] }),
    ];

    const meta = parseTranscriptLines(lines);
    expect(meta.polling_loop_detected).toBe(true);
    expect(meta.polling_streak_max).toBe(1);
    expect(meta.polling_sequence_count).toBe(3);
    expect(meta.polling_wasted_tokens).toBe((50000 + 100) + (52000 + 100) + (54000 + 100));
  });

  it("extractCliLogTimestampMs prioritizes glog prefix, handles +0800 CST, local time without Z, and year rollover", () => {
    // 1. glog prefix takes precedence over body timestamps like "new expiry=..."
    const glogLine =
      "I1204 08:15:30.123456 12345 oauth.go:99] refreshed token, new expiry=2026-12-04T09:15:30+08:00";
    const expectedGlog = new Date(2026, 11, 4, 8, 15, 30, 123).getTime();
    expect(extractCliLogTimestampMs(glogLine, 2026, expectedGlog + 60_000)).toBe(expectedGlog);

    // 2. Year rollover: Dec 31 line inside a Jan 1 reference/fallbackYear rolls back to previous year
    const jan1Ref = new Date(2027, 0, 1, 0, 5, 0, 0).getTime();
    const rolloverLine = "I1231 23:58:10.500 999 main.go:1] closing session";
    expect(extractCliLogTimestampMs(rolloverLine, 2027, jan1Ref)).toBe(
      new Date(2026, 11, 31, 23, 58, 10, 500).getTime(),
    );

    // 3. Explicit offset like +0800 CST is preserved
    const cstLine = "2026-12-04 14:20:05.250 +0800 CST INFO llm_monitor.go: Calling LLM";
    expect(extractCliLogTimestampMs(cstLine)).toBe(Date.parse("2026-12-04T14:20:05.250+08:00"));

    // 4. Date/time without explicit offset is parsed as local time (not forced to UTC 'Z')
    const naiveLine = "2026/12/04 14:20:05.5 INFO http_helpers: request done";
    expect(extractCliLogTimestampMs(naiveLine)).toBe(
      new Date(2026, 11, 4, 14, 20, 5, 500).getTime(),
    );
  });

  it("collectCliLogSignals derives fallbackYear from cli-YYYYMMDD filename for glog lines", async () => {
    const logDir = join(tempDir, "cli-logs-glog");
    await mkdir(logDir, { recursive: true });
    const nowMs = new Date(2025, 11, 4, 12, 0, 0, 0).getTime();

    await writeFile(
      join(logDir, "cli-20251204.log"),
      [
        "I1204 09:00:00.000 100 auth.go:1] applyAuthResult: authMethod=gcp",
        "I1204 09:01:00.000 100 llm_monitor.go:2] Trajectory formatted, length: 400",
        "I1204 09:01:01.000 100 llm_monitor.go:3] Calling LLM (model: MODEL_TIER_FLASH_LITE)",
        "I1204 09:01:02.000 100 llm_monitor.go:4] LLM response received, length: 100",
      ].join("\n") + "\n",
      "utf8",
    );

    const signals = await collectCliLogSignals({
      cliLogDir: logDir,
      saltPath: join(tempDir, ".salt"),
      nowMs,
    });

    expect(signals.backgroundRecords).toHaveLength(1);
    const recTs = Date.parse(signals.backgroundRecords[0]!.ts);
    expect(recTs).toBe(new Date(2025, 11, 4, 9, 1, 0, 0).getTime());
    expect(signals.backgroundRecords[0]!.session_kind).toBe("agy_monitor");
  });

  it("attributes parent, user_subagent, agy_checkpoint and inherits project_hash across invoke_subagent chain", async () => {
    const brainDir = join(tempDir, "brain-subagent");
    const historyPath = join(tempDir, "history.jsonl");
    const salt = "fedcba9876543210fedcba9876543210";
    const nowMs = Date.parse("2026-12-04T12:00:00.000Z");

    const parentId = "aaaaaaaa-1111-2222-3333-444444444444";
    const childId = "bbbbbbbb-1111-2222-3333-444444444444";
    const workspaceDir = "/tmp/fake-workspace-alpha";
    const expectedProjectHash = hashProjectPath(workspaceDir, salt);

    // Only parent is recorded in history.jsonl (child subagent has no entry in history.jsonl)
    await writeFile(
      historyPath,
      JSON.stringify({ conversationId: parentId, workspace: workspaceDir }) + "\n",
      "utf8",
    );

    const parentLogsDir = join(brainDir, parentId, ".system_generated", "logs");
    const childLogsDir = join(brainDir, childId, ".system_generated", "logs");
    await mkdir(parentLogsDir, { recursive: true });
    await mkdir(childLogsDir, { recursive: true });

    await writeFile(
      join(parentLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          ts: "2026-12-04T11:00:00.000Z",
          source: "USER_EXPLICIT",
          role: "user",
        }),
        JSON.stringify({
          ts: "2026-12-04T11:00:05.000Z",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 10_000,
          cache_read_tokens: 40_000,
          output_tokens: 500,
          tool_calls: [
            {
              id: "call_sub_1",
              name: "invoke_subagent",
              args: { TypeName: "research", Model: "flash", Role: "Code Researcher" },
            },
          ],
        }),
        JSON.stringify({
          ts: "2026-12-04T11:00:06.000Z",
          type: "TOOL_RESPONSE",
          tool_call_id: "call_sub_1",
          output: `Subagent launched with conversationId: ${childId}`,
        }),
        JSON.stringify({
          ts: "2026-12-04T11:05:00.000Z",
          type: "CHECKPOINT",
          input_tokens: 1_000,
          cache_read_tokens: 49_000,
          output_tokens: 200,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await writeFile(
      join(childLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          ts: "2026-12-04T11:00:07.000Z",
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM_SDK",
        }),
        JSON.stringify({
          ts: "2026-12-04T11:00:10.000Z",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-tiered-high",
          input_tokens: 24_000,
          cache_read_tokens: 0,
          output_tokens: 1_200,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const collected = await collectTranscriptUsageRecords({
      brainDir,
      historyPath,
      salt,
      nowMs,
    });

    expect(collected.attributed_session_count).toBe(2);
    expect(collected.unattributed_session_count).toBe(0);
    expect(collected.records).toHaveLength(3);

    const parentRec = collected.records.find(
      (r) => r.session_hash === hashSessionId(parentId, salt) && r.session_kind === "parent",
    );
    const checkpointRec = collected.records.find(
      (r) => r.session_kind === "agy_checkpoint",
    );
    const childRec = collected.records.find(
      (r) => r.session_hash === hashSessionId(childId, salt),
    );

    expect(parentRec).toBeDefined();
    expect(parentRec?.project_hash).toBe(expectedProjectHash);

    expect(checkpointRec).toBeDefined();
    expect(checkpointRec?.project_hash).toBe(expectedProjectHash);

    expect(childRec).toBeDefined();
    expect(childRec?.session_kind).toBe("user_subagent");
    expect(childRec?.project_hash).toBe(expectedProjectHash);
    expect(childRec?.parent_session_hash).toBe(hashSessionId(parentId, salt));
    expect(childRec?.subagent_type).toBe("research");
    expect(childRec?.requested_model_tier).toBe("flash");
  });
});
