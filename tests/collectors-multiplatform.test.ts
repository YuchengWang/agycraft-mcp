import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readClaudeCodeRecords } from "../src/collectors/claude-code.js";
import { readCodexRecords } from "../src/collectors/codex.js";
import {
  USAGE_RECORD_WHITELIST_KEYS,
  getOrCreateLocalSalt,
  hashProjectPath,
  hashSessionId,
  resetSaltCache,
  sanitizeUsagePayload,
} from "../src/privacy.js";
import { SnapshotClient } from "../src/remote/snapshot-client.js";
import { createAgycraftServer } from "../src/server.js";
import { queryRollups } from "../src/storage/rollups.js";

describe("Multi-platform collectors (Claude Code & Codex CLI)", () => {
  let tempDir: string;

  beforeEach(async () => {
    resetSaltCache();
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-multiplatform-"));
  });

  afterEach(async () => {
    resetSaltCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("validates privacy.ts whitelist for claude-code/anthropic and codex/openai", async () => {
    const salt = await getOrCreateLocalSalt(join(tempDir, ".salt"));

    const claudeRec = sanitizeUsagePayload(
      {
        ts: "2026-12-06T10:00:00.000Z",
        provider: "anthropic",
        product: "claude-code",
        session_id: "claude-raw-session",
        cwd: "/Users/alice/secret-claude-repo",
        model: "claude-sonnet-4-5-20250929",
        input_tokens: 1500,
        cache_read_tokens: 4000,
        output_tokens: 300,
        prompt: "SECRET_PROMPT_MUST_DROP",
      },
      salt,
    );
    expect(claudeRec.provider).toBe("anthropic");
    expect(claudeRec.product).toBe("claude-code");
    expect(claudeRec.session_hash).toBe(hashSessionId("claude-raw-session", salt));
    expect(claudeRec.project_hash).toBe(hashProjectPath("/Users/alice/secret-claude-repo", salt));
    expect(Object.keys(claudeRec).sort()).toEqual([...USAGE_RECORD_WHITELIST_KEYS].sort());
    expect(JSON.stringify(claudeRec)).not.toContain("SECRET_PROMPT");
    expect(JSON.stringify(claudeRec)).not.toContain("secret-claude-repo");

    const codexRec = sanitizeUsagePayload(
      {
        ts: "2026-12-06T10:05:00.000Z",
        provider: "openai",
        product: "codex",
        session_id: "codex-raw-session",
        cwd: "/Users/alice/secret-codex-repo",
        model: "gpt-5.3-codex",
        input_tokens: 2000,
        cache_read_tokens: 8000,
        output_tokens: 500,
        thinking_tokens: 250,
      },
      salt,
    );
    expect(codexRec.provider).toBe("openai");
    expect(codexRec.product).toBe("codex");
    expect(codexRec.thinking_tokens).toBe(250);
    expect(Object.keys(codexRec).sort()).toEqual([...USAGE_RECORD_WHITELIST_KEYS].sort());
  });

  it("Claude Code collector deduplicates streaming chunks, counts cache/tools, detects sidechain & 429/tool errors", async () => {
    const claudeDir = join(tempDir, "claude-projects");
    const projDir = join(claudeDir, "-Users-alice-proj");
    await mkdir(projDir, { recursive: true });
    const saltPath = join(tempDir, ".salt");

    // Non-jsonl file should be skipped
    await writeFile(join(projDir, "notes.txt"), "ignore me\n", "utf8");

    const sessionFile = join(projDir, "session-main.jsonl");
    const lines = [
      // Streaming chunk 1 for msg_1 (must be superseded by chunk 2)
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-06T10:00:00.000Z",
        sessionId: "cc-sess-1",
        cwd: "/Users/alice/proj",
        isSidechain: false,
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4-5-20250929",
          content: [{ type: "text", text: "PRIVATE_TEXT_1" }],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 400,
            cache_read_input_tokens: 1000,
            output_tokens: 10,
          },
        },
      }),
      // Final chunk 2 for msg_1
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-06T10:00:02.000Z",
        sessionId: "cc-sess-1",
        cwd: "/Users/alice/proj",
        isSidechain: false,
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4-5-20250929",
          content: [
            { type: "text", text: "PRIVATE_TEXT_2" },
            { type: "tool_use", id: "tu_1", name: "Read", input: {} },
            { type: "tool_use", id: "tu_2", name: "Bash", input: {} },
          ],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 400,
            cache_read_input_tokens: 1000,
            output_tokens: 250,
          },
        },
      }),
      // User tool_result with is_error: true -> attaches TOOL_ERROR
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-06T10:00:03.000Z",
        sessionId: "cc-sess-1",
        cwd: "/Users/alice/proj",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_2",
              is_error: true,
              content: "SECRET_STDERR",
            },
          ],
        },
      }),
      // Sidechain subagent turn with 429 API error
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-06T10:01:00.000Z",
        sessionId: "cc-sess-1",
        cwd: "/Users/alice/proj",
        isSidechain: true,
        isApiErrorMessage: true,
        apiErrorStatus: 429,
        requestId: "req_429",
        message: {
          id: "msg_429",
          model: "claude-haiku-4-5",
          content: [],
          usage: {
            input_tokens: 50,
            output_tokens: 0,
          },
        },
      }),
    ];
    await writeFile(sessionFile, lines.join("\n") + "\n", "utf8");

    const records = await readClaudeCodeRecords({ claudeDir, saltPath });
    expect(records).toHaveLength(2);

    const mainRec = records[0]!;
    expect(mainRec.product).toBe("claude-code");
    expect(mainRec.provider).toBe("anthropic");
    expect(mainRec.model).toBe("claude-sonnet-4-5-20250929");
    expect(mainRec.input_tokens).toBe(500); // 100 + 400
    expect(mainRec.cache_read_tokens).toBe(1000);
    expect(mainRec.output_tokens).toBe(250); // final chunk, not 10 + 250
    expect(mainRec.tool_calls).toBe(2);
    expect(mainRec.session_kind).toBe("parent");
    expect(mainRec.error_code).toBe("TOOL_ERROR");
    expect(mainRec.session_hash).toMatch(/^[a-f0-9]{12}$/);
    expect(mainRec.project_hash).toMatch(/^[a-f0-9]{12}$/);

    const sidechainRec = records[1]!;
    expect(sidechainRec.session_kind).toBe("user_subagent");
    expect(sidechainRec.error_code).toBe("429");
    expect(sidechainRec.model).toBe("claude-haiku-4-5");

    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain("PRIVATE_TEXT");
    expect(serialized).not.toContain("SECRET_STDERR");
    expect(serialized).not.toContain("/Users/alice/proj");
    expect(serialized).not.toContain("cc-sess-1");
  });

  it("Codex collector uses single-source token_count, handles subagent, reasoning tokens, and exit_code errors", async () => {
    const codexDir = join(tempDir, "codex-sessions");
    const dayDir = join(codexDir, "2026", "12", "06");
    await mkdir(dayDir, { recursive: true });
    const saltPath = join(tempDir, ".salt");

    await writeFile(join(dayDir, "README.md"), "ignore\n", "utf8");

    const parentFile = join(dayDir, "parent.jsonl");
    const parentLines = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-06T11:00:00.000Z",
        payload: {
          session_id: "codex-parent-1",
          cwd: "/Users/alice/codex-repo",
          model_provider: "openai",
          context_window: 200000,
        },
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-12-06T11:00:01.000Z",
        payload: {
          model: "gpt-5.3-codex",
          cwd: "/Users/alice/codex-repo",
        },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-06T11:00:02.000Z",
        payload: { type: "function_call", name: "shell", arguments: "{}" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-12-06T11:00:03.000Z",
        payload: {
          type: "function_call_output",
          output: JSON.stringify({ output: "failed", metadata: { exit_code: 2 } }),
        },
      }),
      // Duplicate token_usage_record MUST be ignored
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-12-06T11:00:04.000Z",
        payload: { input_tokens: 999999, output_tokens: 999999 },
      }),
      // Authoritative event_msg token_count
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-06T11:00:04.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 7500,
              output_tokens: 400,
              reasoning_output_tokens: 150,
              total_tokens: 10400,
            },
          },
        },
      }),
    ];
    await writeFile(parentFile, parentLines.join("\n") + "\n", "utf8");

    const subagentFile = join(dayDir, "subagent.jsonl");
    const subLines = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-06T11:05:00.000Z",
        payload: {
          id: "codex-sub-1",
          parent_thread_id: "codex-parent-1",
          cwd: "/Users/alice/codex-repo",
          model_provider: "openai",
          source: { subagent: true },
        },
      }),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-5.3-codex-mini" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "custom_tool_call", name: "apply_patch" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-06T11:05:05.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 2000,
              cached_input_tokens: 0,
              output_tokens: 300,
              reasoning_output_tokens: 80,
              total_tokens: 2300,
            },
          },
        },
      }),
    ];
    await writeFile(subagentFile, subLines.join("\n") + "\n", "utf8");

    const records = await readCodexRecords({ codexDir, saltPath });
    expect(records).toHaveLength(2);

    const pRec = records[0]!;
    expect(pRec.product).toBe("codex");
    expect(pRec.provider).toBe("openai");
    expect(pRec.model).toBe("gpt-5.3-codex");
    expect(pRec.input_tokens).toBe(2500); // 10000 - 7500
    expect(pRec.cache_read_tokens).toBe(7500);
    expect(pRec.output_tokens).toBe(400);
    expect(pRec.thinking_tokens).toBe(150);
    expect(pRec.tool_calls).toBe(1);
    expect(pRec.error_code).toBe("EXIT_2");
    expect(pRec.session_kind).toBe("parent");
    expect(pRec.context_used_pct).toBe(5.2); // 10400 / 200000 * 100

    const sRec = records[1]!;
    expect(sRec.session_kind).toBe("user_subagent");
    expect(sRec.parent_session_hash).toBe(pRec.session_hash);
    expect(sRec.model).toBe("gpt-5.3-codex-mini");
    expect(sRec.input_tokens).toBe(2000);
    expect(sRec.thinking_tokens).toBe(80);
    expect(sRec.tool_calls).toBe(1);
    expect(sRec.error_code).toBeNull();
  });

  it("integrates Claude Code and Codex into queryRollups and analyze_token_usage (including readonly mode)", async () => {
    const rollupsDir = join(tempDir, "rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const otelPath = join(tempDir, "otel.jsonl");
    const saltPath = join(tempDir, ".salt");
    const claudeDir = join(tempDir, "claude");
    const codexDir = join(tempDir, "codex");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    const nowIso = new Date().toISOString();
    await writeFile(
      join(claudeDir, "s1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        sessionId: "cc-rollup-1",
        cwd: "/tmp/proj-a",
        message: {
          id: "m1",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 500 },
        },
      }) + "\n",
      "utf8",
    );

    await writeFile(
      join(codexDir, "c1.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: nowIso,
          payload: { session_id: "cx-rollup-1", cwd: "/tmp/proj-a", model_provider: "openai" },
        }),
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: nowIso,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 3000,
                cached_input_tokens: 1000,
                output_tokens: 200,
                reasoning_output_tokens: 50,
                total_tokens: 3200,
              },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const allRollup = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: otelPath,
      brainDir: null,
      historyPath: null,
      claudeDir,
      codexDir,
      saltPath,
      window: "24h",
      granularity: "hourly",
      product: "all",
    });
    expect(allRollup.summary_totals.requests).toBe(2);
    expect(allRollup.summary_totals.input_tokens).toBe(6000); // (1000+2000) + (2000+1000)
    expect(allRollup.summary_totals.cache_read_tokens).toBe(3000);

    const claudeOnlyReadonly = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: otelPath,
      brainDir: null,
      historyPath: null,
      claudeDir,
      codexDir,
      saltPath,
      window: "24h",
      granularity: "hourly",
      product: "claude-code",
      readonly: true,
    });
    expect(claudeOnlyReadonly.summary_totals.requests).toBe(1);
    expect(claudeOnlyReadonly.summary_totals.output_tokens).toBe(500);

    const server = createAgycraftServer({
      snapshotClient: new SnapshotClient({ cacheDir: join(tempDir, "cache"), offlineOnly: true }),
      usageLogPath,
      geminiOtelPath: otelPath,
      claudeDir,
      codexDir,
      saltPath,
      rollupsDir,
      readonly: true,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const codexRes = await client.callTool({
        name: "analyze_token_usage",
        arguments: { window: "24h", product: "codex", granularity: "summary" },
      });
      const codexJson = JSON.parse((codexRes.content as Array<{ text: string }>)[0]!.text);
      expect(codexJson.product_filter).toBe("codex");
      expect(codexJson.record_count).toBe(1);
      expect(codexJson.total_input_tokens).toBe(3000);
      expect(codexJson.total_cache_read_tokens).toBe(1000);
    } finally {
      await client.close();
    }
  });
});
