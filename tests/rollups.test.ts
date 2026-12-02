import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetSaltCache } from "../src/privacy.js";
import { analyzeTokenWindow } from "../src/analyzers/token-window.js";
import { queryRollups } from "../src/storage/rollups.js";
import type { ModelEntry } from "../src/types.js";

describe("Rollup Storage", () => {
  let tempDir: string;

  beforeEach(async () => {
    resetSaltCache();
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-rollups-"));
  });

  afterEach(async () => {
    resetSaltCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("writes hourly/daily/weekly/monthly rollups & watermarks without raw paths or UUIDs", async () => {
    const rollupsDir = join(tempDir, "rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const otelPath = join(tempDir, "telemetry_stats.jsonl");
    const saltPath = join(tempDir, ".salt");

    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-01T08:15:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "raw-secret-uuid-1234",
          workspace_dir: "/home/alice/secret-project",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 10000,
          cache_read_tokens: 4000,
          output_tokens: 500,
          thinking_tokens: 100,
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T08:45:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "raw-secret-uuid-1234",
          workspace_dir: "/home/alice/secret-project",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 5000,
          cache_read_tokens: 10000,
          output_tokens: 300,
          auth_mode: "google_oauth",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const nowMs = Date.parse("2026-12-01T10:00:00Z");
    const res1 = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: otelPath,
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "hourly",
      nowMs,
    });

    expect(res1.time_series_meta.source).toBe("rollups");
    expect(res1.time_series).toHaveLength(1);
    expect(res1.time_series[0]?.bucket).toBe("2026-12-01T08:00:00Z");
    expect(res1.time_series[0]?.requests).toBe(2);
    expect(res1.time_series[0]?.session_count).toBe(1);
    expect(res1.time_series[0]?.uncached_input_tokens).toBe(15000);
    expect(res1.time_series[0]?.cache_read_tokens).toBe(14000);
    expect(res1.time_series[0]?.input_tokens).toBe(29000);
    expect(res1.time_series[0]?.output_tokens).toBe(800);
    expect(res1.time_series[0]?.thinking_tokens).toBe(100);
    expect(res1.time_series[0]?.below_kv_cache_threshold_requests).toBe(0);

    // Check files created & privacy
    const hourlyFiles = await readdir(join(rollupsDir, "hourly"));
    expect(hourlyFiles).toContain("2026-12.json");
    for (const file of ["daily.json", "weekly.json", "monthly.json", "watermarks.json"]) {
      const content = await readFile(join(rollupsDir, file), "utf8");
      expect(content).not.toContain("raw-secret-uuid-1234");
      expect(content).not.toContain("secret-project");
      expect(content).not.toContain(usageLogPath);
    }

    // Append incremental line -> only reads new bytes, no double counting
    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-01T08:15:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "raw-secret-uuid-1234",
          workspace_dir: "/home/alice/secret-project",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 10000,
          cache_read_tokens: 4000,
          output_tokens: 500,
          thinking_tokens: 100,
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T08:45:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "raw-secret-uuid-1234",
          workspace_dir: "/home/alice/secret-project",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 5000,
          cache_read_tokens: 10000,
          output_tokens: 300,
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T09:10:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "raw-secret-uuid-1234",
          workspace_dir: "/home/alice/secret-project",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 2000,
          cache_read_tokens: 0,
          output_tokens: 100,
          auth_mode: "google_oauth",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res2 = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: otelPath,
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "hourly",
      nowMs,
    });
    expect(res2.time_series).toHaveLength(2);
    expect(res2.summary_totals.requests).toBe(3);
    expect(res2.summary_totals.below_kv_cache_threshold_requests).toBe(1);
  });

  it("handles lock contention gracefully via memory_fallback, cleans stale locks, and rebuilds corrupt JSON", async () => {
    const rollupsDir = join(tempDir, "rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");

    await mkdir(rollupsDir, { recursive: true });
    await writeFile(
      usageLogPath,
      JSON.stringify({
        ts: "2026-12-01T08:15:00Z",
        provider: "antigravity",
        product: "agy",
        session_id: "s1",
        model: "gemini-3.8-flash",
        input_tokens: 6000,
        output_tokens: 200,
      }) + "\n",
      "utf8",
    );

    // Active lock -> degrades to memory_fallback without blocking
    const lockPath = join(rollupsDir, ".rollup.lock");
    await writeFile(lockPath, JSON.stringify({ pid: 99999, ts: Date.now() }), "utf8");
    const contended = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "daily",
      nowMs: Date.parse("2026-12-01T10:00:00Z"),
      lockTimeoutMs: 40,
    });
    expect(contended.time_series_meta.source).toBe("memory_fallback");
    expect(contended.time_series).toHaveLength(1);
    await rm(lockPath, { force: true });

    // Stale lock (> 10s) -> automatically cleaned and persisted
    await writeFile(lockPath, JSON.stringify({ pid: 99999, ts: Date.now() - 20_000 }), "utf8");
    const recovered = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "daily",
      nowMs: Date.parse("2026-12-01T10:00:00Z"),
    });
    expect(recovered.time_series_meta.source).toBe("rollups");
    expect(recovered.summary_totals.requests).toBe(1);

    // Corrupt watermarks.json + daily.json -> safely caught and rebuilt
    await writeFile(join(rollupsDir, "watermarks.json"), "{CORRUPT_JSON", "utf8");
    await writeFile(join(rollupsDir, "daily.json"), "{BROKEN", "utf8");
    const rebuilt = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "daily",
      nowMs: Date.parse("2026-12-01T10:00:00Z"),
    });
    expect(rebuilt.time_series_meta.source).toBe("rollups");
    expect(rebuilt.summary_totals.requests).toBe(1);
  });

  it("respects readonly mode (no disk writes), skips cold >30d brain dirs, and supports timezone & max_buckets", async () => {
    const rollupsDir = join(tempDir, "ro-rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const brainDir = join(tempDir, "brain");
    const saltPath = join(tempDir, ".salt");

    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-01T18:00:00Z", // 2026-12-02 02:00 Asia/Shanghai
          provider: "google",
          product: "gemini-cli",
          session_id: "s-tz-1",
          model: "gemini-3.8-flash",
          input_tokens: 5000,
          output_tokens: 100,
        }),
        JSON.stringify({
          ts: "2026-12-02T01:00:00Z", // 2026-12-02 09:00 Asia/Shanghai
          provider: "google",
          product: "gemini-cli",
          session_id: "s-tz-2",
          model: "gemini-3.8-flash",
          input_tokens: 5000,
          output_tokens: 100,
        }),
        JSON.stringify({
          ts: "2026-12-03T01:00:00Z",
          provider: "google",
          product: "gemini-cli",
          session_id: "s-tz-3",
          model: "gemini-3.8-flash",
          input_tokens: 5000,
          output_tokens: 100,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Cold brain dir (> 30d old mtime) should be skipped
    const coldSessionDir = join(brainDir, "cold-session", ".system_generated", "logs");
    await mkdir(coldSessionDir, { recursive: true });
    const coldTranscript = join(coldSessionDir, "transcript.jsonl");
    await writeFile(
      coldTranscript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-02T03:00:00Z",
        model: "gemini-4-hydrogen-medium",
        usage: { input_tokens: 99999, output_tokens: 999 },
      }) + "\n",
      "utf8",
    );
    const oldDate = new Date(Date.parse("2026-12-03T12:00:00Z") - 35 * 86400_000);
    await utimes(coldTranscript, oldDate, oldDate);

    const roRes = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir,
      historyPath: null,
      saltPath,
      window: "7d",
      granularity: "daily",
      timezone: "Asia/Shanghai",
      maxBuckets: 1,
      readonly: true,
      nowMs: Date.parse("2026-12-03T12:00:00Z"),
    });

    expect(roRes.time_series_meta.source).toBe("memory_fallback");
    expect(roRes.time_series_meta.timezone).toBe("Asia/Shanghai");
    expect(roRes.time_series_meta.total_buckets).toBe(2); // Dec 02 + Dec 03 in Shanghai
    expect(roRes.time_series_meta.returned_buckets).toBe(1);
    expect(roRes.time_series_meta.truncated).toBe(true);
    expect(roRes.time_series[0]?.bucket).toBe("2026-12-03");
    // Cold brain transcript was skipped
    expect(roRes.summary_totals.requests).toBe(3);

    // Confirm zero disk writes in readonly mode
    await expect(readdir(rollupsDir)).rejects.toThrow();
  });

  it("detects salt_fingerprint mismatch/legacy rollups: rebuilds when writable and avoids 9x accumulation in readonly", async () => {
    const rollupsDir = join(tempDir, "multi-salt-rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPathA = join(tempDir, "salt-a");
    const saltPathB = join(tempDir, "salt-b");
    await writeFile(saltPathA, "aaaa1111bbbb2222cccc3333dddd4444", "utf8");
    await writeFile(saltPathB, "9999eeee8888ffff7777000066661111", "utf8");

    await writeFile(
      usageLogPath,
      JSON.stringify({
        ts: "2026-12-01T10:00:00Z",
        provider: "google",
        product: "gemini-cli",
        session_id: "sess-1",
        model: "gemini-3.8-flash",
        input_tokens: 1000,
        output_tokens: 200,
      }) + "\n",
      "utf8",
    );

    const nowMs = Date.parse("2026-12-01T12:00:00Z");
    const first = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath: saltPathA,
      window: "7d",
      granularity: "daily",
      nowMs,
    });
    expect(first.summary_totals.requests).toBe(1);
    expect(first.summary_totals.input_tokens).toBe(1000);

    const wmRaw = await readFile(join(rollupsDir, "watermarks.json"), "utf8");
    const wmJson = JSON.parse(wmRaw) as { salt_fingerprint?: string; sources: Record<string, unknown> };
    expect(wmJson.salt_fingerprint).toMatch(/^[a-f0-9]{12}$/);
    expect(wmRaw).not.toContain("aaaa1111bbbb2222");

    // Simulate polluted 8x disk hourly bucket with mismatched salt_fingerprint
    const hourlyPath = join(rollupsDir, "hourly", "2026-12.json");
    const hourlyJson = JSON.parse(await readFile(hourlyPath, "utf8")) as {
      v: number;
      month: string;
      updated_at: string;
      buckets: Record<string, Array<Record<string, unknown>>>;
    };
    const bucketEntries = hourlyJson.buckets["2026-12-01T10:00:00Z"]!;
    bucketEntries[0]!.requests = 8;
    bucketEntries[0]!.input_tokens = 8000;
    bucketEntries[0]!.uncached_input_tokens = 8000;
    bucketEntries[0]!.session_hashes = ["legacy-s1", "legacy-s2", "legacy-s3", "legacy-s4", "legacy-s5", "legacy-s6", "legacy-s7", "legacy-s8"];
    await writeFile(hourlyPath, JSON.stringify(hourlyJson), "utf8");

    // In readonly mode with different salt (saltB): must discard polluted disk buckets and return exact 1x
    const roRes = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath: saltPathB,
      window: "7d",
      granularity: "daily",
      readonly: true,
      nowMs,
    });
    expect(roRes.time_series_meta.source).toBe("memory_fallback");
    expect(roRes.summary_totals.requests).toBe(1);
    expect(roRes.summary_totals.input_tokens).toBe(1000);
    expect(roRes.summary_totals.session_count).toBe(1);

    // In writable mode with saltB: must rebuild from scratch and overwrite polluted 8x disk buckets
    const rwRes = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath: saltPathB,
      window: "7d",
      granularity: "daily",
      nowMs,
    });
    expect(rwRes.time_series_meta.source).toBe("rollups");
    expect(rwRes.summary_totals.requests).toBe(1);
    expect(rwRes.summary_totals.input_tokens).toBe(1000);
    expect(rwRes.summary_totals.session_count).toBe(1);

    // Legacy watermarks without salt_fingerprint also trigger clean fallback in readonly
    const wmNoFp = JSON.parse(await readFile(join(rollupsDir, "watermarks.json"), "utf8")) as {
      v: number;
      sources: Record<string, unknown>;
    };
    delete (wmNoFp as Record<string, unknown>).salt_fingerprint;
    await writeFile(join(rollupsDir, "watermarks.json"), JSON.stringify(wmNoFp), "utf8");
    const roLegacy = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath: saltPathB,
      window: "7d",
      granularity: "daily",
      readonly: true,
      nowMs,
    });
    expect(roLegacy.summary_totals.requests).toBe(1);
    expect(roLegacy.summary_totals.input_tokens).toBe(1000);
  });

  it("prevents duplicate session_hash counting in readonly mode when watermark is missing despite matching salt_fingerprint", async () => {
    const rollupsDir = join(tempDir, "same-salt-ro");
    const brainDir = join(tempDir, "brain");
    const saltPath = join(tempDir, ".salt");
    await writeFile(saltPath, "1234567890abcdef1234567890abcdef", "utf8");

    const sessionLogsDir = join(brainDir, "conv-dup-check", ".system_generated", "logs");
    await mkdir(sessionLogsDir, { recursive: true });
    await writeFile(
      join(sessionLogsDir, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        timestamp: "2026-12-01T10:00:00Z",
        model: "gemini-4-hydrogen-medium",
        usage: { input_tokens: 2500, output_tokens: 300 },
      }) + "\n",
      "utf8",
    );

    const nowMs = Date.parse("2026-12-01T12:00:00Z");
    const initial = await queryRollups({
      rollupsDir,
      usageLogPath: join(tempDir, "missing-usage.jsonl"),
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
      brainDir,
      historyPath: null,
      saltPath,
      window: "7d",
      granularity: "daily",
      nowMs,
    });
    expect(initial.summary_totals.requests).toBe(1);
    expect(initial.summary_totals.input_tokens).toBe(2500);

    // Drop the transcript watermark while keeping matching salt_fingerprint
    const wmPath = join(rollupsDir, "watermarks.json");
    const wm = JSON.parse(await readFile(wmPath, "utf8")) as {
      v: number;
      salt_fingerprint: string;
      sources: Record<string, unknown>;
    };
    wm.sources = {};
    await writeFile(wmPath, JSON.stringify(wm), "utf8");

    // Readonly query must NOT double-count conv-dup-check onto disk buckets
    const roRes = await queryRollups({
      rollupsDir,
      usageLogPath: join(tempDir, "missing-usage.jsonl"),
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
      brainDir,
      historyPath: null,
      saltPath,
      window: "7d",
      granularity: "daily",
      readonly: true,
      nowMs,
    });
    expect(roRes.time_series_meta.source).toBe("memory_fallback");
    expect(roRes.summary_totals.requests).toBe(1);
    expect(roRes.summary_totals.input_tokens).toBe(2500);
    expect(roRes.summary_totals.session_count).toBe(1);
  });

  it("recomputes USD totals and cache savings using current model catalog even when disk buckets hold stale pricing or v1 schema", async () => {
    const rollupsDir = join(tempDir, "reprice-rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");

    await writeFile(
      usageLogPath,
      JSON.stringify({
        ts: "2026-12-01T10:00:00Z",
        provider: "antigravity",
        product: "agy",
        session_id: "sess-reprice-1",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 100_000,
        cache_read_tokens: 2_000_000,
        output_tokens: 10_000,
        auth_mode: "google_oauth",
      }) + "\n",
      "utf8",
    );

    const makeCatalog = (inputUsd: number, cachedInputUsd: number, outputUsd: number): ModelEntry[] => [
      {
        id: "gemini-4-hydrogen",
        api_model_id: "gemini-4-hydrogen-medium",
        display_name: "Gemini 4 Hydrogen",
        provider: "antigravity",
        tier: "standard",
        pricing: {
          input_per_1m_usd: inputUsd,
          cached_input_per_1m_usd: cachedInputUsd,
          output_per_1m_usd: outputUsd,
        },
      } as unknown as ModelEntry,
    ];

    const oldCatalog = makeCatalog(0.3, 0.053, 2.5);
    const newCatalog = makeCatalog(1.9, 0.475, 10.0);
    const nowMs = Date.parse("2026-12-01T12:00:00Z");

    // 1. Write v2 disk rollups under old pricing
    const oldRes = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      models: oldCatalog,
      window: "7d",
      granularity: "daily",
      nowMs,
    });
    expect(oldRes.summary_totals.estimated_cache_savings_usd).toBeCloseTo(0.494, 3);

    // 2. Query in readonly mode with updated pricing -> must reprice from entry.model, not stale disk USD
    const repricedRo = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      models: newCatalog,
      window: "7d",
      granularity: "daily",
      readonly: true,
      nowMs,
    });

    const expectedWindow = analyzeTokenWindow(
      [
        {
          v: 1,
          ts: "2026-12-01T10:00:00Z",
          provider: "antigravity",
          product: "agy",
          session_hash: "s1",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 100_000,
          cache_read_tokens: 2_000_000,
          output_tokens: 10_000,
          thinking_tokens: 0,
          tool_calls: 0,
          turn_index: 1,
          context_used_pct: null,
          error_code: null,
          auth_mode: "google_oauth",
        },
      ],
      { window: "24h", models: newCatalog, nowMs },
    );

    expect(repricedRo.summary_totals.estimated_total_usd).toBe(
      expectedWindow.thinking_cost_estimate.estimated_total_usd,
    );
    expect(repricedRo.summary_totals.estimated_cache_savings_usd).toBe(
      expectedWindow.thinking_cost_estimate.estimated_cache_savings_usd,
    );

    // 3. Legacy v1 hourly file without `model` field triggers clean rebuild in readonly mode
    const hourlyPath = join(rollupsDir, "hourly", "2026-12.json");
    const hourlyJson = JSON.parse(await readFile(hourlyPath, "utf8")) as {
      v: number;
      buckets: Record<string, Array<Record<string, unknown>>>;
    };
    hourlyJson.v = 1;
    for (const entries of Object.values(hourlyJson.buckets)) {
      for (const e of entries) {
        delete e.model;
        e.estimated_total_usd = 0.01;
        e.estimated_cache_savings_usd = 0.01;
      }
    }
    await writeFile(hourlyPath, JSON.stringify(hourlyJson), "utf8");

    const v1Fallback = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing-otel.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      models: newCatalog,
      window: "7d",
      granularity: "daily",
      readonly: true,
      nowMs,
    });
    expect(v1Fallback.time_series_meta.source).toBe("memory_fallback");
    expect(v1Fallback.summary_totals.estimated_cache_savings_usd).toBe(
      expectedWindow.thinking_cost_estimate.estimated_cache_savings_usd,
    );
  });
});
