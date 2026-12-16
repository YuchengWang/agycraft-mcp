import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgycraftServer } from "../src/server.js";
import { SnapshotClient } from "../src/remote/snapshot-client.js";
import { appendUsageRecord, resetSaltCache } from "../src/collectors/agy-hook.js";
import { DOCS_BASE_URL } from "../src/paths.js";

describe("MCP Server (5 tools end-to-end)", () => {
  let tempDir: string;
  let client: Client;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-server-"));
    resetSaltCache();

    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");
    await appendUsageRecord(
      {
        ts: new Date().toISOString(),
        product: "agy",
        model: "gemini-4-neon",
        input_tokens: 15000,
        output_tokens: 3000,
        context_used_pct: 40,
        tool_calls: 2,
        turn_index: 6,
      },
      { logPath: usageLogPath, saltPath },
    );

    const server = createAgycraftServer({
      snapshotClient: new SnapshotClient({
        cacheDir: join(tempDir, "cache"),
        offlineOnly: true,
      }),
      usageLogPath,
      geminiOtelPath: join(tempDir, "nonexistent-otel.jsonl"),
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("registers exactly 5 MCP tools", async () => {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "analyze_token_usage",
      "audit_environment",
      "diagnose_error",
      "get_ecosystem_status",
      "get_saving_recommendations",
      "lookup_model_guide",
    ]);
  });

  it("executes all 5 tools and returns structured JSON responses", async () => {
    const usage = await client.callTool({
      name: "analyze_token_usage",
      arguments: { window: "5h", product: "all" },
    });
    const usageJson = JSON.parse((usage.content as Array<{ text: string }>)[0]!.text);
    expect(usageJson.record_count).toBe(1);
    expect(usageJson.total_input_tokens).toBe(15000);

    const recs = await client.callTool({
      name: "get_saving_recommendations",
      arguments: { window: "24h" },
    });
    const recsJson = JSON.parse((recs.content as Array<{ text: string }>)[0]!.text);
    expect(recsJson.window).toBe("24h");

    const diag = await client.callTool({
      name: "diagnose_error",
      arguments: { error_text: "429 RESOURCE_EXHAUSTED limit: 0", product: "agy" },
    });
    const diagJson = JSON.parse((diag.content as Array<{ text: string }>)[0]!.text);
    expect(diagJson.domain).toBe("quota");
    expect(diagJson.deep_link).toContain(`${DOCS_BASE_URL}/fix/`);
    expect(diagJson.official_source_url).toMatch(/^https:\/\//);

    const guide = await client.callTool({
      name: "lookup_model_guide",
      arguments: { model_id: "argon", include_history: true },
    });
    const guideJson = JSON.parse((guide.content as Array<{ text: string }>)[0]!.text);
    expect(guideJson.deprecation_warnings).toHaveLength(1);
    expect(guideJson.chronicle_history.length).toBeGreaterThanOrEqual(1);
    expect(guideJson.official_source_urls.length).toBeGreaterThanOrEqual(1);

    const status = await client.callTool({
      name: "get_ecosystem_status",
      arguments: { plan: "pro", timezone: "Asia/Shanghai" },
    });
    const statusJson = JSON.parse((status.content as Array<{ text: string }>)[0]!.text);
    expect(["operational", "degraded", "outage"]).toContain(statusJson.overall_status);
    expect(statusJson.dashboard_url).toBe(DOCS_BASE_URL);
    expect(statusJson.countdown.timezone).toBe("Asia/Shanghai");
    expect(statusJson.official_source_urls.length).toBeGreaterThanOrEqual(1);
  }, 15000);

  it("get_ecosystem_status surfaces update_notice when remote status.json has newer agycraft_mcp", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/status.json")) {
        return new Response(
          JSON.stringify({
            schema_version: "1.0.0",
            generated_at: "2026-12-05T00:00:00Z",
            overall_status: "operational",
            surfaces: [],
            active_incidents: [],
            latest_versions: { agycraft_mcp: "99.0.0" },
            sources_checked: [],
          }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const updateServer = createAgycraftServer({
      snapshotClient: new SnapshotClient({
        cacheDir: join(tempDir, "update-cache"),
        fetchFn: mockFetch,
      }),
      usageLogPath: join(tempDir, "missing-usage.jsonl"),
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
    });

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "update-test-client", version: "0.1.0" });
    await Promise.all([updateServer.connect(st), c.connect(ct)]);
    try {
      const res = await c.callTool({
        name: "get_ecosystem_status",
        arguments: { plan: "pro" },
      });
      const json = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(json.update_notice).toBeDefined();
      expect(json.update_notice.update_available).toBe(true);
      expect(json.update_notice.latest_version).toBe("99.0.0");
      expect(json.update_notice.message).toContain("npx -y agycraft-mcp@latest");
    } finally {
      await c.close();
    }
  });

  it("falls back to transcript_activity_fallback when usage.jsonl & telemetry_stats.jsonl have 0 records", async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), "agycraft-fallback-"));
    try {
      const brainDir = join(emptyDir, "brain");
      const logsDir = join(brainDir, "session-uuid-hidden", ".system_generated", "logs");
      await mkdir(logsDir, { recursive: true });
      const recentIso = new Date(Date.now() - 3600 * 1000).toISOString();
      await writeFile(
        join(logsDir, "transcript.jsonl"),
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: recentIso,
          content: "CONFIDENTIAL_PROMPT_TEXT",
        }),
        "utf8",
      );

      const fallbackServer = createAgycraftServer({
        snapshotClient: new SnapshotClient({
          cacheDir: join(emptyDir, "cache"),
          offlineOnly: true,
        }),
        usageLogPath: join(emptyDir, "missing-usage.jsonl"),
        geminiOtelPath: join(emptyDir, "missing-otel.jsonl"),
        brainDir,
      });

      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "fallback-test-client", version: "0.1.0" });
      await Promise.all([fallbackServer.connect(st), c.connect(ct)]);

      const usage = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", product: "all" },
      });
      const usageJson = JSON.parse((usage.content as Array<{ text: string }>)[0]!.text);
      expect(usageJson.record_count).toBe(0);
      expect(usageJson.data_mode).toBe("transcript_timestamps_only");
      expect(usageJson.session_count).toBe(1);
      expect(usageJson.activity_summary).toContain("1 active AGY session(s)");
      expect(usageJson.transcript_activity_fallback.source).toBe("transcript_timestamps");
      expect(usageJson.transcript_activity_fallback.window_5h.turn_count).toBe(1);
      expect(usageJson.transcript_activity_fallback.window_5h.estimated_5h_reset_at).toBeTruthy();

      const status = await c.callTool({
        name: "get_ecosystem_status",
        arguments: { timezone: "Asia/Shanghai" },
      });
      const statusJson = JSON.parse((status.content as Array<{ text: string }>)[0]!.text);
      expect(statusJson.data_mode).toBe("transcript_timestamps_only");
      expect(statusJson.session_count).toBe(1);
      expect(statusJson.activity_summary).toContain("1 active AGY session(s)");
      expect(statusJson.transcript_activity_fallback.source).toBe("transcript_timestamps");
      expect(statusJson.countdown.rolling_5h.estimated_relief_iso).toBeTruthy();
      expect(statusJson.countdown.rolling_5h.estimated_relief_local).toBeTruthy();
      expect(JSON.stringify(statusJson)).not.toContain("CONFIDENTIAL_PROMPT_TEXT");
      expect(JSON.stringify(statusJson)).not.toContain("session-uuid-hidden");

      await c.close();
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it("reports hook_events_without_tokens when usage.jsonl has records without token counts", async () => {
    const hookOnlyDir = await mkdtemp(join(tmpdir(), "agycraft-hook-only-"));
    try {
      const usageLogPath = join(hookOnlyDir, "usage.jsonl");
      const saltPath = join(hookOnlyDir, ".salt");
      await appendUsageRecord(
        {
          ts: new Date().toISOString(),
          product: "agy",
          model: "unknown",
          input_tokens: 0,
          output_tokens: 0,
        },
        { logPath: usageLogPath, saltPath },
      );

      const hookServer = createAgycraftServer({
        snapshotClient: new SnapshotClient({
          cacheDir: join(hookOnlyDir, "cache"),
          offlineOnly: true,
        }),
        usageLogPath,
        geminiOtelPath: join(hookOnlyDir, "missing-otel.jsonl"),
        brainDir: join(hookOnlyDir, "missing-brain"),
        historyPath: join(hookOnlyDir, "missing-history.jsonl"),
        saltPath,
      });

      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "hook-only-test-client", version: "0.1.0" });
      await Promise.all([hookServer.connect(st), c.connect(ct)]);

      const usage = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", product: "all" },
      });
      const usageJson = JSON.parse((usage.content as Array<{ text: string }>)[0]!.text);
      expect(usageJson.record_count).toBe(1);
      expect(usageJson.total_tokens).toBe(0);
      expect(usageJson.data_mode).toBe("hook_events_without_tokens");
      expect(usageJson.usage_note).toContain("without token or model fields");

      const status = await c.callTool({
        name: "get_ecosystem_status",
        arguments: { timezone: "UTC" },
      });
      const statusJson = JSON.parse((status.content as Array<{ text: string }>)[0]!.text);
      expect(statusJson.data_mode).toBe("hook_events_without_tokens");
      expect(statusJson.usage_note).toContain("without token or model fields");
      expect(statusJson.countdown.rolling_5h.is_local_estimate).toBe(true);
      expect(statusJson.countdown.rolling_5h.estimate_note).toContain("earliest local event timestamp");
      expect(statusJson.countdown.rolling_7d.is_local_estimate).toBe(true);

      await c.close();
    } finally {
      await rm(hookOnlyDir, { recursive: true, force: true });
    }
  });

  it("skips global brain scan in get_ecosystem_status when AGYCRAFT_CONFIG_DIR sandbox is active", async () => {
    const sandboxDir = await mkdtemp(join(tmpdir(), "agycraft-sandbox-iso-"));
    const prevConfig = process.env.AGYCRAFT_CONFIG_DIR;
    const prevBrain = process.env.AGYCRAFT_BRAIN_DIR;
    try {
      process.env.AGYCRAFT_CONFIG_DIR = sandboxDir;
      delete process.env.AGYCRAFT_BRAIN_DIR;

      const sandboxServer = createAgycraftServer({
        snapshotClient: new SnapshotClient({
          cacheDir: join(sandboxDir, "cache"),
          offlineOnly: true,
        }),
        usageLogPath: join(sandboxDir, "usage.jsonl"),
        geminiOtelPath: join(sandboxDir, "missing-otel.jsonl"),
      });

      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "sandbox-iso-client", version: "0.1.0" });
      await Promise.all([sandboxServer.connect(st), c.connect(ct)]);

      const status = await c.callTool({
        name: "get_ecosystem_status",
        arguments: { timezone: "UTC" },
      });
      const statusJson = JSON.parse((status.content as Array<{ text: string }>)[0]!.text);
      expect(statusJson.session_count).toBe(0);
      expect(statusJson.activity_summary).toBeUndefined();
      expect(statusJson.transcript_activity_fallback.window_5h.session_count).toBe(0);
      expect(statusJson.transcript_activity_fallback.window_7d.session_count).toBe(0);

      await c.close();
    } finally {
      if (prevConfig === undefined) delete process.env.AGYCRAFT_CONFIG_DIR;
      else process.env.AGYCRAFT_CONFIG_DIR = prevConfig;
      if (prevBrain === undefined) delete process.env.AGYCRAFT_BRAIN_DIR;
      else process.env.AGYCRAFT_BRAIN_DIR = prevBrain;
      await rm(sandboxDir, { recursive: true, force: true });
    }
  });

  it("counts distinct non-hex session_hash records and KV-cache cold requests in analyze_token_usage", async () => {
    const multiDir = await mkdtemp(join(tmpdir(), "agycraft-multisess-"));
    try {
      const usageLogPath = join(multiDir, "usage.jsonl");
      const nowIso = new Date().toISOString();
      await writeFile(
        usageLogPath,
        [
          JSON.stringify({ ts: nowIso, product: "agy", session_hash: "sess_snowball1", model: "gemini-4-neon", input_tokens: 2000, output_tokens: 200 }),
          JSON.stringify({ ts: nowIso, product: "agy", session_hash: "sess_mismatch1", model: "gemini-4-hydrogen", input_tokens: 3000, output_tokens: 300 }),
          JSON.stringify({ ts: nowIso, product: "agy", session_hash: "sess_think1", model: "gemini-4-neon", input_tokens: 10000, output_tokens: 500 }),
        ].join("\n"),
        "utf8",
      );

      const s = createAgycraftServer({
        snapshotClient: new SnapshotClient({ cacheDir: join(multiDir, "cache"), offlineOnly: true }),
        usageLogPath,
        geminiOtelPath: join(multiDir, "missing-otel.jsonl"),
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "multisess-client", version: "0.1.0" });
      await Promise.all([s.connect(st), c.connect(ct)]);

      const usage = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", product: "all" },
      });
      const usageJson = JSON.parse((usage.content as Array<{ text: string }>)[0]!.text);
      expect(usageJson.record_count).toBe(3);
      expect(usageJson.session_count).toBe(3);
      expect(usageJson.below_kv_cache_threshold_requests).toBe(2);

      await c.close();
    } finally {
      await rm(multiDir, { recursive: true, force: true });
    }
  });

  it("exposes loopThreshold and workspace_dir .geminiignore check in get_saving_recommendations, and supports provider='antigravity' for hydrogen", async () => {
    const listed = await client.listTools();
    const recTool = listed.tools.find((t) => t.name === "get_saving_recommendations");
    const props = (recTool?.inputSchema as { properties?: Record<string, unknown> })?.properties;
    expect(props).toHaveProperty("loopThreshold");
    expect(props).toHaveProperty("workspace_dir");

    const transcriptPath = join(tempDir, "short-loop.jsonl");
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ role: "tool", tool_name: "run_command", exit_code: 1 }),
        JSON.stringify({ role: "tool", tool_name: "run_command", exit_code: 1 }),
      ].join("\n"),
      "utf8",
    );

    const recs = await client.callTool({
      name: "get_saving_recommendations",
      arguments: {
        window: "24h",
        transcript_path: transcriptPath,
        loopThreshold: 2,
        workspace_dir: tempDir,
      },
    });
    const recsJson = JSON.parse((recs.content as Array<{ text: string }>)[0]!.text);
    const categories = (recsJson.recommendations as Array<{ category: string }>).map((r) => r.category);
    expect(categories).toContain("infinite_loop_warning");
    expect(categories).toContain("missing_geminiignore");
    const ignoreRec = (recsJson.recommendations as Array<{ category: string; action: string }>).find(
      (r) => r.category === "missing_geminiignore",
    );
    expect(ignoreRec?.action).toContain(".venv/");
    expect(ignoreRec?.action).toContain("*.parquet");

    const guide = await client.callTool({
      name: "lookup_model_guide",
      arguments: { model_id: "hydrogen", provider: "antigravity" },
    });
    const guideJson = JSON.parse((guide.content as Array<{ text: string }>)[0]!.text);
    expect(guideJson.models.length).toBeGreaterThanOrEqual(1);
    expect((guideJson.models as Array<{ id: string }>).some((m) => m.id === "gemini-4-hydrogen")).toBe(true);
  });

  it("supports project vs global scope, transcript_token_logs fallback, auth_mode filter, and auth_context in status", async () => {
    const isoDir = await mkdtemp(join(tmpdir(), "agycraft-scope-"));
    try {
      const brainDir = join(isoDir, "brain");
      const historyPath = join(isoDir, "history.jsonl");
      const saltPath = join(isoDir, ".salt");
      const workspaceA = join(isoDir, "secret-repo-a");
      const workspaceB = join(isoDir, "secret-repo-b");

      const sessA = "aaaa1111-2222-3333-4444-555555555555";
      const sessB = "bbbb1111-2222-3333-4444-666666666666";
      const sessSub = "cccc1111-2222-3333-4444-777777777777";

      await mkdir(join(brainDir, sessA, ".system_generated", "logs"), { recursive: true });
      await mkdir(join(brainDir, sessB, ".system_generated", "logs"), { recursive: true });
      await mkdir(join(brainDir, sessSub, ".system_generated", "logs"), { recursive: true });

      await writeFile(
        historyPath,
        [
          JSON.stringify({ display: "PRIVATE_A", timestamp: Date.now(), workspace: workspaceA, conversationId: sessA }),
          JSON.stringify({ display: "PRIVATE_B", timestamp: Date.now(), workspace: workspaceB, conversationId: sessB }),
        ].join("\n"),
        "utf8",
      );

      const recentIso = new Date(Date.now() - 600_000).toISOString();
      await writeFile(
        join(brainDir, sessA, ".system_generated", "logs", "transcript.jsonl"),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: recentIso,
          model: "gemini-4-hydrogen-medium",
          input_tokens: 12000,
          cache_read_tokens: 3000,
          output_tokens: 400,
        }),
        "utf8",
      );
      await writeFile(
        join(brainDir, sessB, ".system_generated", "logs", "transcript.jsonl"),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: recentIso,
          model: "gemini-4-neon",
          input_tokens: 8000,
          cache_read_tokens: 0,
          output_tokens: 200,
        }),
        "utf8",
      );
      await writeFile(
        join(brainDir, sessSub, ".system_generated", "logs", "transcript.jsonl"),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: recentIso,
          model: "gemini-3.8-flash",
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 50,
        }),
        "utf8",
      );

      const scopeServer = createAgycraftServer({
        snapshotClient: new SnapshotClient({ cacheDir: join(isoDir, "cache"), offlineOnly: true }),
        usageLogPath: join(isoDir, "missing-usage.jsonl"),
        geminiOtelPath: join(isoDir, "missing-otel.jsonl"),
        brainDir,
        historyPath,
        saltPath,
        authContext: {
          active_auth_mode: "google_oauth",
          detected_modes: ["google_oauth", "gcp_adc"],
          has_mixed_auth: true,
          isolation_note: "Mixed auth test note",
        },
      });

      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "scope-test-client", version: "0.1.0" });
      await Promise.all([scopeServer.connect(st), c.connect(ct)]);

      const globalUsage = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", product: "all", scope: "global" },
      });
      const globalJson = JSON.parse((globalUsage.content as Array<{ text: string }>)[0]!.text);
      expect(globalJson.data_mode).toBe("transcript_token_logs");
      expect(globalJson.scope).toBe("global");
      expect(globalJson.total_input_tokens).toBe(24000);
      expect(globalJson.session_count).toBe(3);

      const projUsage = await c.callTool({
        name: "analyze_token_usage",
        arguments: {
          window: "5h",
          product: "all",
          scope: "project",
          workspace_dir: workspaceA,
        },
      });
      const projText = (projUsage.content as Array<{ text: string }>)[0]!.text;
      const projJson = JSON.parse(projText);
      expect(projJson.data_mode).toBe("transcript_token_logs");
      expect(projJson.scope).toBe("project");
      expect(projJson.project_hash).toMatch(/^[a-f0-9]{12}$/);
      expect(projJson.total_input_tokens).toBe(15000);
      expect(projJson.total_output_tokens).toBe(400);
      expect(projJson.session_count).toBe(1);
      expect(projJson.unattributed_sessions_excluded).toBe(1);
      expect(projText).not.toContain("secret-repo-a");
      expect(projText).not.toContain("PRIVATE_A");

      const mismatchAuth = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", auth_mode: "api_key" },
      });
      const mismatchJson = JSON.parse((mismatchAuth.content as Array<{ text: string }>)[0]!.text);
      expect(mismatchJson.record_count).toBe(0);

      const status = await c.callTool({
        name: "get_ecosystem_status",
        arguments: { scope: "project", workspace_dir: workspaceA },
      });
      const statusText = (status.content as Array<{ text: string }>)[0]!.text;
      const statusJson = JSON.parse(statusText);
      expect(statusJson.data_mode).toBe("transcript_token_logs");
      expect(statusJson.scope).toBe("project");
      expect(statusJson.project_hash).toBe(projJson.project_hash);
      expect(statusJson.session_count).toBe(1);
      expect(statusJson.auth_context.has_mixed_auth).toBe(true);
      expect(statusJson.auth_context.active_auth_mode).toBe("google_oauth");
      expect(statusText).not.toContain("secret-repo-a");

      await c.close();
    } finally {
      await rm(isoDir, { recursive: true, force: true });
    }
  });

  it("supports time_series rollups, merges OTel + AGY transcript by product, and guards inactive auth_mode fallback", async () => {
    const isoDir = await mkdtemp(join(tmpdir(), "agycraft-srv-p0-"));
    try {
      const brainDir = join(isoDir, "brain");
      const historyPath = join(isoDir, "history.jsonl");
      const otelPath = join(isoDir, "telemetry_stats.jsonl");
      const usageLogPath = join(isoDir, "usage.jsonl");
      const saltPath = join(isoDir, ".salt");
      const rollupsDir = join(isoDir, "rollups");
      const workspaceA = join(isoDir, "ws-a");
      await mkdir(workspaceA, { recursive: true });

      const nowIso = new Date(Date.now() - 10 * 60_000).toISOString();
      const agySession = "agy-sess-1";
      await mkdir(join(brainDir, agySession, ".system_generated", "logs"), {
        recursive: true,
      });
      await writeFile(
        historyPath,
        JSON.stringify({
          conversationId: agySession,
          workspace: workspaceA,
          timestamp: Date.now() - 600_000,
        }) + "\n",
        "utf8",
      );
      await writeFile(
        join(brainDir, agySession, ".system_generated", "logs", "transcript.jsonl"),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          timestamp: nowIso,
          model: "gemini-4-hydrogen-medium",
          usage: { input_tokens: 10000, cache_read_tokens: 5000, output_tokens: 300 },
        }) + "\n",
        "utf8",
      );

      // OTel has Gemini CLI data too
      await writeFile(
        otelPath,
        JSON.stringify({
          timestamp: nowIso,
          attributes: {
            "session.id": "gemini-cli-1",
            "gen_ai.request.model": "gemini-3.8-flash",
            "gen_ai.usage.input_tokens": 4000,
            "gen_ai.usage.output_tokens": 200,
          },
        }) + "\n",
        "utf8",
      );

      const s = createAgycraftServer({
        snapshotClient: new SnapshotClient({ cacheDir: join(isoDir, "cache") }),
        usageLogPath,
        geminiOtelPath: otelPath,
        brainDir,
        historyPath,
        saltPath,
        rollupsDir,
        authContext: {
          active_auth_mode: "google_oauth",
          detected_modes: ["google_oauth"],
          has_mixed_auth: false,
          isolation_note: "Google OAuth active",
        },
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "test-client-p0", version: "0.2.0" });
      await Promise.all([s.connect(st), c.connect(ct)]);

      // 1. product='all' merges OTel + AGY transcript instead of short-circuiting AGY
      const summaryRes = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", product: "all", granularity: "summary" },
      });
      const summaryJson = JSON.parse(
        (summaryRes.content as Array<{ text: string }>)[0]!.text,
      );
      expect(summaryJson.record_count).toBe(2);
      expect(summaryJson.total_uncached_input_tokens).toBe(14000);
      expect(summaryJson.total_cache_read_tokens).toBe(5000);
      expect(summaryJson.time_series).toBeUndefined();

      // 2. granularity='daily' returns flat time_series & time_series_meta without nested by_model
      const tsRes = await c.callTool({
        name: "analyze_token_usage",
        arguments: {
          window: "30d",
          granularity: "daily",
          timezone: "UTC",
          max_buckets: 10,
        },
      });
      const tsJson = JSON.parse((tsRes.content as Array<{ text: string }>)[0]!.text);
      expect(Array.isArray(tsJson.time_series)).toBe(true);
      expect(tsJson.time_series.length).toBeGreaterThanOrEqual(1);
      expect(tsJson.time_series[0].by_model).toBeUndefined();
      expect(tsJson.time_series_meta.granularity).toBe("daily");
      expect(tsJson.time_series_meta.source).toBe("rollups");

      // 3. Inactive auth_mode ('api_key') must return session_count=0 and never fall back to global transcript activity
      const emptyAuthRes = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "5h", auth_mode: "api_key" },
      });
      const emptyAuthJson = JSON.parse(
        (emptyAuthRes.content as Array<{ text: string }>)[0]!.text,
      );
      expect(emptyAuthJson.record_count).toBe(0);
      expect(emptyAuthJson.session_count).toBe(0);
      expect(emptyAuthJson.transcript_activity_fallback).toBeUndefined();
      expect(emptyAuthJson.usage_note).toContain('auth_mode="api_key"');

      const emptyAuthStatus = await c.callTool({
        name: "get_ecosystem_status",
        arguments: { auth_mode: "api_key" },
      });
      const emptyStatusJson = JSON.parse(
        (emptyAuthStatus.content as Array<{ text: string }>)[0]!.text,
      );
      expect(emptyStatusJson.session_count).toBe(0);
      expect(emptyStatusJson.transcript_activity_fallback).toBeUndefined();
      expect(emptyStatusJson.usage_note).toContain('auth_mode="api_key"');

      // 4. get_saving_recommendations supports scope='project', timezone, behavior_summary, and executive_summary
      const listedTools = await c.listTools();
      const recTool = listedTools.tools.find((t) => t.name === "get_saving_recommendations");
      expect(
        (recTool?.inputSchema as { properties?: Record<string, unknown> })?.properties,
      ).toHaveProperty("timezone");

      const recsGlobalRes = await c.callTool({
        name: "get_saving_recommendations",
        arguments: { window: "7d", scope: "global", timezone: "Asia/Shanghai" },
      });
      const recsGlobalText = (recsGlobalRes.content as Array<{ text: string }>)[0]!.text;
      const recsGlobalJson = JSON.parse(recsGlobalText);
      expect(recsGlobalJson.behavior_summary).toBeDefined();
      expect(recsGlobalJson.behavior_summary.project_share_of_global_pct).toBeNull();
      expect(recsGlobalJson.behavior_summary.auth_context).toEqual({
        active_auth_mode: "google_oauth",
        has_mixed_auth: false,
      });
      expect(Array.isArray(recsGlobalJson.behavior_summary.top_models)).toBe(true);
      expect(recsGlobalJson.behavior_summary.top_models[0]).toHaveProperty("token_share_pct");
      expect(Array.isArray(recsGlobalJson.behavior_summary.peak_hours)).toBe(true);
      expect(typeof recsGlobalJson.executive_summary).toBe("string");
      expect(recsGlobalJson.executive_summary).toContain("API-equivalent shadow cost saved");
      expect(recsGlobalText).not.toContain(workspaceA);
      expect(recsGlobalText).not.toContain(isoDir);

      const recsRes = await c.callTool({
        name: "get_saving_recommendations",
        arguments: {
          window: "24h",
          scope: "project",
          workspace_dir: workspaceA,
          timezone: "Asia/Shanghai",
        },
      });
      const recsText = (recsRes.content as Array<{ text: string }>)[0]!.text;
      const recsJson = JSON.parse(recsText);
      expect(recsJson.scope).toBe("project");
      expect(recsJson.analyzed_records).toBe(1);
      expect(typeof recsJson.behavior_summary.project_share_of_global_pct).toBe("number");
      expect(recsJson.behavior_summary.project_share_of_global_pct).toBeGreaterThan(0);
      expect(recsJson.behavior_summary.project_share_of_global_pct).toBeLessThan(100);
      expect(recsJson.behavior_summary.peak_hours.length).toBe(1);
      expect(recsJson.executive_summary).toContain("24h project summary:");
      expect(recsText).not.toContain(workspaceA);
      expect(recsText).not.toContain(isoDir);

      await c.close();
    } finally {
      await rm(isoDir, { recursive: true, force: true });
    }
  });

  it("excludes deprecated gemini-3.8-flash from lookup_model_guide task recommendations while keeping explicit lookup", async () => {
    const fixtureSnapshotsDir = join(tempDir, "fixture-snapshots");
    await mkdir(fixtureSnapshotsDir, { recursive: true });

    const makeFixtureModel = (overrides: {
      id: string;
      provider: string;
      lifecycle?: string;
      codename?: string | null;
      aliases?: string[];
      replacement_model_id?: string | null;
      best_for?: string[];
      summary?: string;
      cost_tier?: string;
    }) => ({
      id: overrides.id,
      provider: overrides.provider,
      api_model_id: overrides.id,
      aliases: overrides.aliases ?? [],
      display_name: overrides.id,
      family: overrides.provider === "anthropic" ? "Claude" : "Gemini",
      codename: overrides.codename ?? null,
      lifecycle: overrides.lifecycle ?? "active",
      deprecated_date: overrides.lifecycle === "deprecated" ? "2026-10-01" : null,
      replacement_model_id: overrides.replacement_model_id ?? null,
      summary: overrides.summary ?? `${overrides.id} summary`,
      specs: {
        context_window_tokens: 200_000,
        max_output_tokens: 16_384,
        supports_thinking: false,
        thinking_levels: ["off"],
        implicit_cache_min_tokens: 4096,
        speed_tier: "fast",
        reasoning_tier: "standard",
        modalities_in: ["text"],
        modalities_out: ["text"],
      },
      pricing: {
        input_per_1m_usd: 1.5,
        output_per_1m_usd: 7.5,
        cached_input_per_1m_usd: 0.15,
        thinking_billed_as_output: true,
      },
      quota_profile: {
        shared_bucket_cost_tier: overrides.cost_tier ?? "low",
      },
      best_for: overrides.best_for ?? ["fast batch"],
      not_recommended_for: [],
      official_source_urls: ["https://ai.google.dev/gemini-api/docs/models"],
    });

    await writeFile(
      join(fixtureSnapshotsDir, "models.json"),
      JSON.stringify({
        schema_version: "1.0.0",
        generated_at: "2026-12-01T00:00:00.000Z",
        source: "test-fixture",
        models: [
          makeFixtureModel({
            id: "gemini-3.8-flash",
            provider: "google",
            lifecycle: "deprecated",
            codename: "Flash",
            aliases: ["gemini-3-8-flash", "MODEL_TIER_FLASH"],
            replacement_model_id: "gemini-4-hydrogen",
            best_for: ["fast batch"],
          }),
          makeFixtureModel({
            id: "gemini-4-hydrogen",
            provider: "google",
            codename: "Hydrogen",
            aliases: ["agy-hydrogen"],
            best_for: ["fast batch", "quick qa"],
          }),
          makeFixtureModel({
            id: "gemini-3.5-flash-lite",
            provider: "google",
            codename: "Flash-Lite",
            aliases: ["MODEL_TIER_FLASH_LITE"],
            best_for: ["fast batch"],
          }),
          makeFixtureModel({ id: "claude-sonnet-4-5", provider: "anthropic" }),
          makeFixtureModel({ id: "claude-sonnet-5-5", provider: "anthropic" }),
          makeFixtureModel({ id: "claude-opus-4-6", provider: "anthropic" }),
          makeFixtureModel({ id: "claude-haiku-4-5", provider: "anthropic" }),
          makeFixtureModel({
            id: "claude-legacy-removed",
            provider: "anthropic",
            lifecycle: "removed",
          }),
        ],
      }),
      "utf8",
    );

    await writeFile(
      join(fixtureSnapshotsDir, "chronicle.json"),
      JSON.stringify({
        schema_version: "1.0.0",
        generated_at: "2026-12-01T00:00:00.000Z",
        source: "test-fixture",
        entries: [
          {
            id: "chr-38-flash",
            date: "2026-10-01",
            title: "Deprecated gemini-3.8-flash",
            summary: "Replaced by gemini-4-hydrogen",
            entity_ids: ["gemini-3.8-flash"],
            impact: "medium",
          },
        ],
      }),
      "utf8",
    );

    const fixtureServer = createAgycraftServer({
      snapshotClient: new SnapshotClient({
        cacheDir: join(tempDir, "fixture-cache"),
        snapshotsDir: fixtureSnapshotsDir,
        offlineOnly: true,
      }),
      usageLogPath: join(tempDir, "usage.jsonl"),
      geminiOtelPath: join(tempDir, "nonexistent-otel.jsonl"),
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const fixtureClient = new Client({ name: "fixture-client", version: "0.1.0" });
    await Promise.all([fixtureServer.connect(st), fixtureClient.connect(ct)]);

    try {
      const taskRes = await fixtureClient.callTool({
        name: "lookup_model_guide",
        arguments: { task: "fast batch", provider: "all" },
      });
      const taskJson = JSON.parse((taskRes.content as Array<{ text: string }>)[0]!.text);
      const recommended = taskJson.models as Array<{ id: string; lifecycle: string }>;
      expect(recommended.length).toBeGreaterThan(0);
      expect(recommended.every((m) => m.lifecycle !== "deprecated" && m.lifecycle !== "removed")).toBe(true);
      expect(recommended.some((m) => m.id === "gemini-3.8-flash")).toBe(false);

      const explicitRes = await fixtureClient.callTool({
        name: "lookup_model_guide",
        arguments: { model_id: "gemini-3.8-flash", include_history: true },
      });
      const explicitJson = JSON.parse((explicitRes.content as Array<{ text: string }>)[0]!.text);
      expect((explicitJson.models as Array<{ id: string }>).some((m) => m.id === "gemini-3.8-flash")).toBe(true);
      expect(explicitJson.deprecation_warnings).toHaveLength(1);
      expect(explicitJson.deprecation_warnings[0]).toMatchObject({
        model: "gemini-3.8-flash",
        lifecycle: "deprecated",
        replacement_model_id: "gemini-4-hydrogen",
      });

      // Supports provider='anthropic' and alias lookup while excluding removed models
      const anthropicRes = await fixtureClient.callTool({
        name: "lookup_model_guide",
        arguments: { provider: "anthropic" },
      });
      const anthropicJson = JSON.parse((anthropicRes.content as Array<{ text: string }>)[0]!.text);
      const anthropicModels = anthropicJson.models as Array<{ id: string; provider: string }>;
      expect(anthropicModels.length).toBeGreaterThanOrEqual(4);
      expect(anthropicModels.every((m) => m.provider === "anthropic")).toBe(true);
      expect(anthropicModels.some((m) => m.id === "claude-sonnet-4-5")).toBe(true);
      expect(anthropicModels.some((m) => m.id === "claude-legacy-removed")).toBe(false);

      const aliasRes = await fixtureClient.callTool({
        name: "lookup_model_guide",
        arguments: { model_id: "MODEL_TIER_FLASH_LITE" },
      });
      const aliasJson = JSON.parse((aliasRes.content as Array<{ text: string }>)[0]!.text);
      expect((aliasJson.models as Array<{ id: string }>).some((m) => m.id === "gemini-3.5-flash-lite")).toBe(true);
    } finally {
      await fixtureClient.close();
    }
  });

  it("auto-detects latest transcript.jsonl in get_saving_recommendations and exposes polling_waste_summary in analyze_token_usage", async () => {
    const isoDir = await mkdtemp(join(tmpdir(), "agycraft-srv-poll-"));
    try {
      const brainDir = join(isoDir, "brain");
      const sessDir = join(brainDir, "poll-sess-1", ".system_generated", "logs");
      await mkdir(sessDir, { recursive: true });
      const nowIso = new Date(Date.now() - 5 * 60_000).toISOString();
      const lines = [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          timestamp: nowIso,
          model: "gemini-4-hydrogen",
          input_tokens: 3000,
          cache_read_tokens: 135000,
          output_tokens: 100,
          tool_calls: [{ name: "manage_task", args: { Action: "status", TaskId: "t1" } }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          timestamp: nowIso,
          model: "gemini-4-hydrogen",
          input_tokens: 3100,
          cache_read_tokens: 136000,
          output_tokens: 120,
          tool_calls: [{ name: "manage_task", args: { Action: "status", TaskId: "t2" } }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          timestamp: nowIso,
          model: "gemini-4-hydrogen",
          input_tokens: 3200,
          cache_read_tokens: 137000,
          output_tokens: 90,
          tool_calls: [{ name: "manage_task", args: { Action: "list", TaskId: "t3" } }],
        }),
      ];
      await writeFile(join(sessDir, "transcript.jsonl"), lines.join("\n"), "utf8");

      const pollServer = createAgycraftServer({
        snapshotClient: new SnapshotClient({ cacheDir: join(isoDir, "cache") }),
        usageLogPath: join(isoDir, "usage.jsonl"),
        geminiOtelPath: join(isoDir, "telemetry.jsonl"),
        brainDir,
        historyPath: null,
        cliLogDir: null,
        saltPath: join(isoDir, ".salt"),
        rollupsDir: join(isoDir, "rollups"),
        readonly: false,
      });

      const [ct, st] = InMemoryTransport.createLinkedPair();
      const c = new Client({ name: "poll-test-client", version: "0.1.0" });
      await Promise.all([pollServer.connect(st), c.connect(ct)]);

      // Without explicit transcript_path, get_saving_recommendations auto-detects latest transcript
      const recRes = await c.callTool({
        name: "get_saving_recommendations",
        arguments: { window: "24h", scope: "global" },
      });
      const recJson = JSON.parse((recRes.content as Array<{ text: string }>)[0]!.text);
      expect(recJson.transcript_structure?.polling_loop_detected).toBe(true);
      const pollRec = (recJson.recommendations as Array<{ category: string; severity: string }>).find(
        (r) => r.category === "polling_loop",
      );
      expect(pollRec).toBeDefined();
      expect(pollRec?.severity).toBe("high");

      // analyze_token_usage exposes polling_waste_summary
      const usageRes = await c.callTool({
        name: "analyze_token_usage",
        arguments: { window: "24h", product: "all", scope: "global" },
      });
      const usageJson = JSON.parse((usageRes.content as Array<{ text: string }>)[0]!.text);
      expect(usageJson.polling_waste_summary).toMatchObject({
        polling_loop_detected: true,
        polling_sequence_count: 3,
        polling_streak_max: 3,
        polling_tools: ["manage_task"],
      });
      expect(usageJson.polling_waste_summary.polling_wasted_tokens).toBeGreaterThan(400_000);

      await c.close();
    } finally {
      await rm(isoDir, { recursive: true, force: true });
    }
  });

  it("exposes audit_environment tool returning local MCP and rules hygiene summary", async () => {
    const listed = await client.listTools();
    const auditTool = listed.tools.find((t) => t.name === "audit_environment");
    expect(auditTool).toBeDefined();

    const res = await client.callTool({
      name: "audit_environment",
      arguments: {
        cwd: tempDir,
        lang: "en",
        include_details: false,
      },
    });
    const json = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(json).toHaveProperty("status");
    expect(json).toHaveProperty("mcp_summary");
    expect(json).toHaveProperty("rules_hygiene");
    expect(json).not.toHaveProperty("global_servers");
  });

  it("exposes accurate MCP annotations on all 6 registered tools", async () => {
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((t) => [t.name, t.annotations]));

    const expectedOpenWorldTrue = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    };

    for (const toolName of [
      "analyze_token_usage",
      "get_saving_recommendations",
      "diagnose_error",
      "lookup_model_guide",
      "get_ecosystem_status",
    ]) {
      expect(byName.get(toolName)).toEqual(expectedOpenWorldTrue);
    }

    expect(byName.get("audit_environment")).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("returns structured isError JSON when a tool handler catches an unexpected error", async () => {
    const failingSnapshotClient = {
      get: async () => {
        throw new Error("simulated snapshot failure");
      },
    } as unknown as SnapshotClient;

    const failingServer = createAgycraftServer({
      snapshotClient: failingSnapshotClient,
      usageLogPath: join(tempDir, "usage.jsonl"),
      geminiOtelPath: join(tempDir, "nonexistent-otel.jsonl"),
    });

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const errClient = new Client({ name: "err-test-client", version: "0.1.0" });
    await Promise.all([failingServer.connect(st), errClient.connect(ct)]);
    try {
      for (const [name, args] of [
        ["analyze_token_usage", { window: "5h" }],
        ["get_saving_recommendations", { window: "24h" }],
        ["diagnose_error", { error_text: "429 RESOURCE_EXHAUSTED" }],
        ["lookup_model_guide", { model_id: "neon" }],
        ["get_ecosystem_status", {}],
      ] as const) {
        const res = await errClient.callTool({ name, arguments: args });
        expect(res.isError).toBe(true);
        const payload = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
        expect(payload).toEqual({
          error: true,
          tool: name,
          message: "simulated snapshot failure",
        });
      }
    } finally {
      await errClient.close();
    }
  });
});
