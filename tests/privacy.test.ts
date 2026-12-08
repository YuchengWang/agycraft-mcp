import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendUsageRecord,
  USAGE_RECORD_WHITELIST_KEYS,
  resetSaltCache,
} from "../src/collectors/agy-hook.js";
import { readGeminiOtelRecords } from "../src/collectors/gemini-otel.js";
import {
  analyzeTranscriptStructure,
  scanTranscriptActivity,
} from "../src/collectors/transcript-meta.js";
import { runDoctor, formatDoctorReport } from "../src/cli/doctor.js";
import { detectAuthContext } from "../src/collectors/auth-detector.js";
import { buildConversationProjectIndex } from "../src/collectors/transcript-meta.js";
import { getOrCreateLocalSalt, sanitizeUsagePayload } from "../src/privacy.js";

describe("Privacy & Compliance Red Lines", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-privacy-"));
    resetSaltCache();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("strips prompts, code, file paths, project names, emails, and secrets before writing usage.jsonl", async () => {
    const logPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");

    const poisonedPayload = {
      ts: "2026-11-26T02:30:00.000Z",
      provider: "antigravity",
      product: "agy",
      session_id: "/Users/alice/secret-project/session-99",
      model: "gemini-4-neon",
      input_tokens: 12000,
      output_tokens: 1500,
      context_used_pct: 42.5,
      tool_calls: 3,
      turn_index: 7,
      error_code: null,
      // Poisoned sensitive fields that MUST NEVER be written
      prompt: "SUPER_SECRET_USER_PROMPT_DO_NOT_LOG",
      response: "CONFIDENTIAL_ASSISTANT_REPLY",
      code: "const apiKey = 'AIzaSySecretKey123456789';",
      file_path: "/home/alice/private-repo/src/secret.ts",
      project_name: "top-secret-merger-project",
      email: "alice@secret-corp.com",
      oauth_token: "ya29.a0AfH6SMB_SECRET_OAUTH_TOKEN",
    };

    const record = await appendUsageRecord(poisonedPayload, { logPath, saltPath });
    const rawWritten = await readFile(logPath, "utf8");
    const parsed = JSON.parse(rawWritten.trim()) as Record<string, unknown>;

    // Exact whitelist keys only
    expect(Object.keys(parsed).sort()).toEqual([...USAGE_RECORD_WHITELIST_KEYS].sort());
    expect(record.session_hash).toMatch(/^[a-f0-9]{12}$/);

    // Assert zero sensitive strings appear anywhere in the file
    const forbidden = [
      "SUPER_SECRET_USER_PROMPT",
      "CONFIDENTIAL_ASSISTANT_REPLY",
      "AIzaSySecretKey",
      "private-repo",
      "top-secret-merger",
      "alice@secret-corp.com",
      "ya29.a0AfH6SMB",
      "/Users/alice",
    ];
    for (const secret of forbidden) {
      expect(rawWritten).not.toContain(secret);
    }
  });

  it("rejects file paths or emails smuggled inside model or error_code fields", async () => {
    const logPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");

    const record = await appendUsageRecord(
      {
        model: "/home/alice/secret-model.bin",
        error_code: "Failed for alice@corp.com at /var/secret/key.pem (429)",
      },
      { logPath, saltPath },
    );

    expect(record.model).toBe("unknown");
    expect(record.error_code).toBe("429");
    const raw = await readFile(logPath, "utf8");
    expect(raw).not.toContain("alice");
    expect(raw).not.toContain("secret");
  });

  it("never retains prompts or secrets from Gemini CLI telemetry_stats.jsonl", async () => {
    const otelPath = join(tempDir, "telemetry_stats.jsonl");
    const line = JSON.stringify({
      timestamp: "2026-11-26T02:00:00.000Z",
      attributes: {
        "gen_ai.request.model": "gemini-3.8-flash",
        "gen_ai.usage.input_tokens": 5200,
        "gen_ai.usage.output_tokens": 600,
        "gen_ai.prompt": "SECRET_OTEL_PROMPT_CONTENT",
        "gen_ai.completion": "SECRET_OTEL_COMPLETION",
        "user.email": "bob@private.io",
        "session.id": "bob-private-session-id",
      },
    });
    await writeFile(otelPath, `${line}\n`, "utf8");

    const records = await readGeminiOtelRecords({ otelPath });
    expect(records).toHaveLength(1);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain("SECRET_OTEL_PROMPT");
    expect(serialized).not.toContain("SECRET_OTEL_COMPLETION");
    expect(serialized).not.toContain("bob@private.io");
    expect(serialized).not.toContain("bob-private-session-id");
  });

  it("never retains prompt text, tool args, or file paths from transcript.jsonl", async () => {
    const transcriptPath = join(tempDir, "transcript.jsonl");
    const lines = [
      JSON.stringify({
        role: "user",
        content: "PRIVATE_PROMPT_WITH_PASSWORD_XYZ",
        file_path: "/home/user/secret-app/main.ts",
      }),
      JSON.stringify({
        role: "tool",
        tool_name: "run_command",
        arguments: { cmd: "cat /etc/shadow && echo SECRET_ARG" },
        output: "SECRET_TOOL_OUTPUT_DATA",
        is_error: true,
      }),
    ];
    await writeFile(transcriptPath, lines.join("\n"), "utf8");

    const meta = await analyzeTranscriptStructure(transcriptPath);
    const serialized = JSON.stringify(meta);
    expect(meta.total_steps).toBe(2);
    expect(meta.tool_error_count).toBe(1);
    expect(serialized).not.toContain("PRIVATE_PROMPT");
    expect(serialized).not.toContain("secret-app");
    expect(serialized).not.toContain("SECRET_ARG");
    expect(serialized).not.toContain("SECRET_TOOL_OUTPUT");
  });

  it("doctor NEVER reads or prints secret/token/key/proxy-password values", async () => {
    const mcpPath = join(tempDir, "mcp_config.json");
    await writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          myserver: {
            command: "npx",
            args: ["-y", "example-mcp"],
            env: {
              GITHUB_TOKEN: "ghp_SUPER_SECRET_MCP_TOKEN_99999",
              OPENAI_API_KEY: "sk-SUPER_SECRET_API_KEY_88888",
            },
          },
        },
      }),
      "utf8",
    );

    const report = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      mcpConfigPaths: [mcpPath],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      env: {
        GEMINI_API_KEY: "AIzaSy_SUPER_SECRET_GEMINI_KEY_77777",
        MY_PRIVATE_SECRET: "TOP_SECRET_ENV_VALUE_66666",
        HTTPS_PROXY: "http://alice:PROXY_PASSWORD_55555@proxy.corp:8080",
      },
    });

    const formatted = formatDoctorReport(report);
    const jsonDump = JSON.stringify(report);

    for (const secret of [
      "ghp_SUPER_SECRET_MCP_TOKEN_99999",
      "sk-SUPER_SECRET_API_KEY_88888",
      "AIzaSy_SUPER_SECRET_GEMINI_KEY_77777",
      "TOP_SECRET_ENV_VALUE_66666",
      "PROXY_PASSWORD_55555",
    ]) {
      expect(formatted).not.toContain(secret);
      expect(jsonDump).not.toContain(secret);
    }
  });

  it("source code contains ZERO undocumented Google/AGY internal endpoints or credential file reads", async () => {
    const srcRoot = new URL("../src", import.meta.url).pathname;
    const files: string[] = [];

    async function walk(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full);
        } else if (e.name.endsWith(".ts")) {
          files.push(full);
        }
      }
    }

    await walk(srcRoot);
    expect(files.length).toBeGreaterThan(5);

    const forbiddenEndpointPatterns = [
      "daily-cloudcode-pa.googleapis.com",
      "cloudcode-pa.googleapis.com",
    ];
    const credentialFilePatterns = [
      "application_default_credentials.json",
      "oauth_creds.json",
    ];

    for (const f of files) {
      const content = await readFile(f, "utf8");
      for (const pattern of forbiddenEndpointPatterns) {
        expect(content, `Forbidden reference "${pattern}" in ${f}`).not.toContain(pattern);
      }
      if (!f.endsWith("auth-detector.ts")) {
        for (const pattern of credentialFilePatterns) {
          expect(content, `Forbidden credential reference "${pattern}" in ${f}`).not.toContain(
            pattern,
          );
        }
      } else {
        // auth-detector.ts may only check existsSync/statSync, never readFile/readFileSync
        expect(content).toContain("existsSync(oauthCredsPath)");
        expect(content).toContain("existsSync(adcPath)");
        expect(content).not.toMatch(/readFile(?:Sync)?\s*\(\s*(?:oauthCredsPath|adcPath)/);
        expect(content).not.toMatch(/createReadStream\s*\(\s*(?:oauthCredsPath|adcPath)/);
      }
    }
  });

  it("scanTranscriptActivity NEVER leaks prompt text, model responses, code diffs, file paths, or session UUIDs", async () => {
    const brainDir = join(tempDir, "brain");
    const secretUuid = "deadbeef-1234-5678-90ab-secretuuid99";
    const logsDir = join(brainDir, secretUuid, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });

    const nowMs = Date.parse("2026-11-26T10:00:00.000Z");
    await writeFile(
      join(logsDir, "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-26T09:00:00.000Z",
        content: "SECRET_USER_PROMPT_SHOULD_NEVER_LEAK",
        thinking: "SECRET_MODEL_THINKING_TEXT",
        diff: "--- a/secret_file.ts\n+++ b/secret_file.ts",
        file_path: "/home/alice/top-secret-repo/credentials.ts",
      }),
      "utf8",
    );

    const activity = await scanTranscriptActivity({ brainDir, nowMs });
    const serialized = JSON.stringify(activity);

    expect(activity.window_5h.turn_count).toBe(1);
    for (const forbidden of [
      secretUuid,
      "SECRET_USER_PROMPT",
      "SECRET_MODEL_THINKING",
      "secret_file.ts",
      "/home/alice/top-secret-repo",
      "credentials.ts",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("detectAuthContext NEVER reads credential file contents or exposes env secret values", async () => {
    const geminiDir = join(tempDir, ".gemini");
    const gcloudDir = join(tempDir, ".config", "gcloud");
    await mkdir(geminiDir, { recursive: true });
    await mkdir(gcloudDir, { recursive: true });

    await writeFile(
      join(geminiDir, "oauth_creds.json"),
      JSON.stringify({ refresh_token: "1//SUPER_SECRET_OAUTH_REFRESH_TOKEN" }),
      "utf8",
    );
    await writeFile(
      join(gcloudDir, "application_default_credentials.json"),
      JSON.stringify({ client_secret: "SUPER_SECRET_ADC_CLIENT_SECRET" }),
      "utf8",
    );

    const ctx = await detectAuthContext({
      homeDir: tempDir,
      env: {
        GEMINI_API_KEY: "AIzaSy_SUPER_SECRET_KEY_VALUE",
        GOOGLE_CLOUD_PROJECT: "my-secret-gcp-project-id",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/secret-sa-key.json",
      },
    });

    const serialized = JSON.stringify(ctx);
    expect(ctx.has_mixed_auth).toBe(true);
    expect(ctx.detected_modes).toHaveLength(3);
    expect(ctx.detected_modes).toContain("google_oauth");
    expect(ctx.detected_modes.some((m) => m === "gcp_adc" || m === "gcp_vertex_adc")).toBe(true);
    expect(ctx.detected_modes.some((m) => m === "api_key" || m === "gemini_api_key")).toBe(true);
    for (const secret of [
      "SUPER_SECRET_OAUTH_REFRESH_TOKEN",
      "SUPER_SECRET_ADC_CLIENT_SECRET",
      "AIzaSy_SUPER_SECRET_KEY_VALUE",
      "my-secret-gcp-project-id",
      "/tmp/secret-sa-key.json",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("hashes workspace_dir/cwd and history.jsonl workspaces with .salt while discarding display & raw paths", async () => {
    const sanitized = sanitizeUsagePayload(
      {
        workspace_dir: "/home/alice/top-secret-workspace",
        cwd: "/home/alice/another-secret-dir",
        auth_mode: "google_oauth",
      },
      "local-test-salt-1234",
    );
    expect(sanitized.project_hash).toMatch(/^[a-f0-9]{12}$/);
    expect(sanitized.auth_mode).toBe("google_oauth");
    expect(JSON.stringify(sanitized)).not.toContain("top-secret-workspace");
    expect(JSON.stringify(sanitized)).not.toContain("another-secret-dir");

    const historyPath = join(tempDir, "history.jsonl");
    await writeFile(
      historyPath,
      JSON.stringify({
        display: "TOP_SECRET_USER_DISPLAY_PROMPT",
        timestamp: 1764140000000,
        workspace: "/home/alice/top-secret-workspace",
        conversationId: "conv-uuid-1",
      }),
      "utf8",
    );

    const index = await buildConversationProjectIndex(historyPath, "local-test-salt-1234");
    expect(index.get("conv-uuid-1")).toBe(sanitized.project_hash);
    const indexSerialized = JSON.stringify(Object.fromEntries(index));
    expect(indexSerialized).not.toContain("TOP_SECRET_USER_DISPLAY_PROMPT");
    expect(indexSerialized).not.toContain("top-secret-workspace");
  });

  it("projects cache_read_tokens and thinking_tokens as non-negative ints and uses local salt instead of static defaults", async () => {
    const sanitized = sanitizeUsagePayload(
      {
        ts: "2026-12-01T00:00:00Z",
        model: "gemini-3.8-flash",
        input_tokens: 1200.9,
        cache_read_tokens: { nested: 500, secret: "leak" },
        thinking_tokens: -42,
      },
      "salt-a",
    );
    expect(sanitized.input_tokens).toBe(1200);
    expect(sanitized.cache_read_tokens).toBe(0);
    expect(sanitized.thinking_tokens).toBe(0);

    const sanitizedValid = sanitizeUsagePayload(
      {
        ts: "2026-12-01T00:00:00Z",
        model: "gemini-3.8-flash",
        input_tokens: 1000,
        cache_read_tokens: 5000.7,
        thinking_tokens: 300.2,
      },
      "salt-a",
    );
    expect(sanitizedValid.cache_read_tokens).toBe(5000);
    expect(sanitizedValid.thinking_tokens).toBe(300);

    const otelPath = join(tempDir, "otel.jsonl");
    await writeFile(
      otelPath,
      JSON.stringify({
        timestamp: "2026-12-01T00:00:00Z",
        attributes: {
          "session.id": "same-raw-session-uuid",
          "gen_ai.request.model": "gemini-3.8-flash",
          "gen_ai.usage.input_tokens": 1000,
          "gen_ai.usage.output_tokens": 200,
        },
      }) + "\n",
      "utf8",
    );

    const r1 = await readGeminiOtelRecords({
      otelPath,
      saltPath: join(tempDir, "salt-1"),
    });
    resetSaltCache();
    const r2 = await readGeminiOtelRecords({
      otelPath,
      saltPath: join(tempDir, "salt-2"),
    });
    expect(r1[0]?.session_hash).not.toBe(r2[0]?.session_hash);
  });

  it("isolates salt cache by resolved saltPath across config directories in the same process", async () => {
    const saltPathA = join(tempDir, "cfg-a", ".salt");
    const saltPathB = join(tempDir, "cfg-b", ".salt");
    await mkdir(join(tempDir, "cfg-a"), { recursive: true });
    await mkdir(join(tempDir, "cfg-b"), { recursive: true });
    await writeFile(saltPathA, "aaaa1111bbbb2222cccc3333dddd4444", "utf8");
    await writeFile(saltPathB, "9999eeee8888ffff7777000066661111", "utf8");

    // Without calling resetSaltCache() between calls, each saltPath keeps its own cached salt
    const firstA = await getOrCreateLocalSalt(saltPathA);
    const firstB = await getOrCreateLocalSalt(saltPathB);
    expect(firstA).toBe("aaaa1111bbbb2222cccc3333dddd4444");
    expect(firstB).toBe("9999eeee8888ffff7777000066661111");
    expect(firstA).not.toBe(firstB);

    // Overwrite disk files and verify per-path cache isolation & targeted reset
    await writeFile(saltPathA, "11112222333344445555666677778888", "utf8");
    expect(await getOrCreateLocalSalt(saltPathA)).toBe("aaaa1111bbbb2222cccc3333dddd4444");
    expect(await getOrCreateLocalSalt(saltPathB)).toBe("9999eeee8888ffff7777000066661111");

    resetSaltCache(saltPathA);
    expect(await getOrCreateLocalSalt(saltPathA)).toBe("11112222333344445555666677778888");
    expect(await getOrCreateLocalSalt(saltPathB)).toBe("9999eeee8888ffff7777000066661111");
  });

  it("never leaks file paths or tool arguments when computing redundant_read_file_count and polling_dup_count", async () => {
    const transcriptPath = join(tempDir, "redundant_privacy.jsonl");
    const lines = [
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/Users/alice/secret-repo/credentials.ts" } }),
      JSON.stringify({ role: "tool", tool_name: "read_file", arguments: { Path: "/Users/alice/secret-repo/credentials.ts" } }),
      JSON.stringify({ role: "tool", tool_name: "manage_task", arguments: { TaskId: "secret-task-token-999", Action: "status" } }),
      JSON.stringify({ role: "tool", tool_name: "manage_task", arguments: { TaskId: "secret-task-token-999", Action: "status" } }),
    ];
    await writeFile(transcriptPath, lines.join("\n"), "utf8");

    const meta = await analyzeTranscriptStructure(transcriptPath);
    const serialized = JSON.stringify(meta);
    expect(meta.redundant_read_file_count).toBe(1);
    expect(meta.polling_dup_count).toBe(2);
    expect(serialized).not.toContain("secret-repo");
    expect(serialized).not.toContain("credentials.ts");
    expect(serialized).not.toContain("secret-task-token-999");
  });

  it("sanitizes v0.3.0 subagent/session_kind whitelist fields and rejects injected paths or emails", () => {
    const salt = "0123456789abcdef0123456789abcdef";

    const poisoned = sanitizeUsagePayload(
      {
        session_id: "child-conv-1",
        parent_session_id: "11111111-2222-3333-4444-555555555555",
        session_kind: "user_subagent",
        subagent_type: "/Users/alice/secret-prompt/hacked",
        requested_model_tier: "FLASH",
      },
      salt,
    );
    expect(poisoned.session_kind).toBe("user_subagent");
    expect(poisoned.subagent_type).toBeNull();
    expect(poisoned.requested_model_tier).toBe("flash");
    expect(poisoned.parent_session_hash).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(poisoned)).not.toContain("11111111-2222");
    expect(JSON.stringify(poisoned)).not.toContain("alice");

    const valid = sanitizeUsagePayload(
      {
        session_id: "child-conv-2",
        parent_session_hash: "abcdef123456",
        session_kind: "agy_checkpoint",
        subagent_type: "senior-cua-engineer",
        requested_model_tier: "omitted",
      },
      salt,
    );
    expect(valid.session_kind).toBe("agy_checkpoint");
    expect(valid.parent_session_hash).toBe("abcdef123456");
    expect(valid.subagent_type).toBe("senior-cua-engineer");
    expect(valid.requested_model_tier).toBe("omitted");

    const invalidEnum = sanitizeUsagePayload(
      {
        session_kind: "arbitrary_evil_kind",
        subagent_type: "alice@corp.com",
        requested_model_tier: "gpt-99-secret",
      },
      salt,
    );
    expect(invalidEnum.session_kind).toBeNull();
    expect(invalidEnum.subagent_type).toBeNull();
    expect(invalidEnum.requested_model_tier).toBeNull();
  });
});
