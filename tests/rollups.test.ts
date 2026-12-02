import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetSaltCache } from "../src/privacy.js";
import { analyzeTokenWindow } from "../src/analyzers/token-window.js";
import { queryRollups, readRollupCostSummary } from "../src/storage/rollups.js";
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
    const rootFiles = await readdir(rollupsDir);
    expect(rootFiles).not.toContain("daily.json");
    expect(rootFiles).not.toContain("weekly.json");
    expect(rootFiles).not.toContain("monthly.json");
    expect(rootFiles).toContain("watermarks.json");

    const wmContent = await readFile(join(rollupsDir, "watermarks.json"), "utf8");
    expect(wmContent).not.toContain("raw-secret-uuid-1234");
    expect(wmContent).not.toContain("secret-project");
    expect(wmContent).not.toContain(usageLogPath);
    const wmParsed = JSON.parse(wmContent) as {
      v: number;
      fingerprint?: string;
      pkg_version?: string;
      models_fingerprint?: string;
      salt_fingerprint?: string;
    };
    expect(wmParsed.v).toBe(2);
    expect(wmParsed.fingerprint).toBe(
      `${wmParsed.pkg_version}:${wmParsed.models_fingerprint}:${wmParsed.salt_fingerprint}`,
    );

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

    // Corrupt watermarks.json + hourly file -> safely caught and rebuilt
    await writeFile(join(rollupsDir, "watermarks.json"), "{CORRUPT_JSON", "utf8");
    await writeFile(join(rollupsDir, "hourly", "2026-12.json"), "{BROKEN", "utf8");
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

  it("readRollupCostSummary reads hourly cache lock-free without scanning brainDir and separates auth channels", async () => {
    const rollupsDir = join(tempDir, "rollups");
    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");
    const nowMs = Date.parse("2026-12-01T12:00:00Z");

    // 1. Cold state (no cache yet) -> has_cache: false
    const cold = await readRollupCostSummary({ rollupsDir, nowMs });
    expect(cold.has_cache).toBe(false);
    expect(cold.windows["24h"].total_requests).toBe(0);

    // 2. Populate rollups with variants + deprecated model + mixed auth modes
    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-01T10:00:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "s1",
          model: "gemini-4-hydrogen-medium",
          input_tokens: 100_000,
          output_tokens: 10_000,
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T10:30:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "s1",
          model: "agy-hydrogen",
          input_tokens: 100_000,
          output_tokens: 10_000,
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T11:00:00Z",
          provider: "google",
          product: "gemini-cli",
          session_id: "s2",
          model: "gemini-3-8-flash",
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          error_code: "429",
          auth_mode: "gcp_adc",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const catalog: ModelEntry[] = [
      {
        id: "gemini-4-hydrogen",
        provider: "google",
        api_model_id: "gemini-4-hydrogen",
        aliases: ["agy-hydrogen"],
        display_name: "Gemini 4 Hydrogen",
        family: "Gemini 4",
        lifecycle: "active",
        summary: "Hydrogen",
        specs: {
          context_window_tokens: 1048576,
          max_output_tokens: 65536,
          supports_thinking: true,
          thinking_levels: ["low", "medium", "high"],
          implicit_cache_min_tokens: 4096,
          speed_tier: "fast",
          reasoning_tier: "high",
          modalities_in: ["text"],
          modalities_out: ["text"],
        },
        pricing: {
          input_per_1m_usd: 0.5,
          cached_input_per_1m_usd: 0.125,
          output_per_1m_usd: 3.0,
          thinking_billed_as_output: true,
        },
        quota_profile: { shared_bucket_cost_tier: "low" },
        best_for: [],
        not_recommended_for: [],
        official_source_urls: [],
      },
      {
        id: "gemini-3.8-flash",
        provider: "google",
        api_model_id: "gemini-3.8-flash",
        aliases: ["gemini-3-8-flash"],
        display_name: "Gemini 3.8 Flash",
        family: "Gemini 3",
        lifecycle: "deprecated",
        deprecated_date: "2026-12-01",
        replacement_model_id: "gemini-4-hydrogen",
        summary: "Deprecated Flash",
        specs: {
          context_window_tokens: 1048576,
          max_output_tokens: 65536,
          supports_thinking: true,
          thinking_levels: ["low", "medium", "high"],
          implicit_cache_min_tokens: 4096,
          speed_tier: "fast",
          reasoning_tier: "standard",
          modalities_in: ["text"],
          modalities_out: ["text"],
        },
        pricing: {
          input_per_1m_usd: 1.5,
          cached_input_per_1m_usd: 0.15,
          output_per_1m_usd: 7.5,
          thinking_billed_as_output: true,
        },
        quota_profile: { shared_bucket_cost_tier: "medium" },
        best_for: [],
        not_recommended_for: [],
        official_source_urls: [],
      },
    ];

    await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: join(tempDir, "missing.jsonl"),
      brainDir: null,
      historyPath: null,
      saltPath,
      models: catalog,
      window: "24h",
      granularity: "hourly",
      nowMs,
    });

    const summary = await readRollupCostSummary({
      rollupsDir,
      models: catalog,
      nowMs,
    });
    expect(summary.has_cache).toBe(true);

    const w5h = summary.windows["5h"];
    expect(w5h.total_requests).toBe(3);
    expect(w5h.rate_limit_429_count).toBe(1);
    expect(w5h.by_model_auth).toHaveLength(2);
    expect(w5h.by_model_auth.find((r) => r.model === "gemini-4-hydrogen")?.requests).toBe(2);
    expect(w5h.by_model_auth.find((r) => r.model === "gemini-3.8-flash")?.auth_mode).toBe("gcp_adc");

    // Auth channels strictly separated
    const oauthGroup = w5h.by_auth_channel.find((g) => g.auth_mode === "google_oauth");
    const gcpGroup = w5h.by_auth_channel.find((g) => g.auth_mode === "gcp_adc");
    expect(oauthGroup?.requests).toBe(2);
    expect(gcpGroup?.requests).toBe(1);

    // Deprecated model alert detected
    expect(w5h.deprecated_models_in_use).toHaveLength(1);
    expect(w5h.deprecated_models_in_use[0]).toMatchObject({
      model: "gemini-3.8-flash",
      lifecycle: "deprecated",
      replacement_model_id: "gemini-4-hydrogen",
    });

    // Lock-free: no .rollup.lock left behind
    const files = await readdir(rollupsDir);
    expect(files).not.toContain(".rollup.lock");
  });

  it("resets last_step_index and last_model when transcript is truncated (resetRequired)", async () => {
    const rollupsDir = join(tempDir, "rollups-reset");
    const brainDir = join(tempDir, "brain-reset");
    const sessDir = join(brainDir, "sess-reset", ".system_generated", "logs");
    await mkdir(sessDir, { recursive: true });
    const saltPath = join(tempDir, ".salt-reset");
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const transcriptPath = join(sessDir, "transcript.jsonl");

    // 1. Initial larger transcript with step_index 1..10 and model gemini-4-neon
    const initialLines = Array.from({ length: 10 }, (_, idx) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: idx + 1,
        timestamp: `2026-12-01T11:0${idx}:00.000Z`,
        model: "gemini-4-neon",
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    ).join("\n") + "\n";
    await writeFile(transcriptPath, initialLines, "utf8");

    const noUsage = join(tempDir, "no-usage-reset.jsonl");
    const noOtel = join(tempDir, "no-otel-reset.jsonl");
    const noHistory = join(tempDir, "no-history-reset");

    await queryRollups({
      rollupsDir,
      brainDir,
      historyPath: noHistory,
      usageLogPath: noUsage,
      geminiOtelPath: noOtel,
      saltPath,
      granularity: "hourly",
      nowMs,
    });

    // 2. Truncate/rewrite transcript with smaller size, step_index 1, and missing model on first event
    const resetLines = [
      JSON.stringify({
        type: "CHECKPOINT",
        step_index: 1,
        timestamp: "2026-12-01T11:30:00.000Z",
        usage: { input_tokens: 200, output_tokens: 80 },
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        timestamp: "2026-12-01T11:31:00.000Z",
        model: "gemini-4-hydrogen",
        usage: { input_tokens: 300, output_tokens: 90 },
      }),
    ].join("\n") + "\n";
    await writeFile(transcriptPath, resetLines, "utf8");

    await queryRollups({
      rollupsDir,
      brainDir,
      historyPath: noHistory,
      usageLogPath: noUsage,
      geminiOtelPath: noOtel,
      saltPath,
      granularity: "hourly",
      nowMs,
    });

    const summary = await readRollupCostSummary({
      rollupsDir,
      models: [],
      nowMs,
    });
    const w5h = summary.windows["5h"];
    // Both truncated-file events (step 1 & 2) must be ingested and attributed to gemini-4-hydrogen, not old gemini-4-neon
    const hydrogenRow = w5h.by_model_auth.find((r) => r.model === "gemini-4-hydrogen");
    expect(hydrogenRow?.requests).toBe(2);
    expect(hydrogenRow?.uncached_input_tokens).toBe(500);
  });

  it("deduplicates same-second cli-*.log background calls without dropping or double-counting", async () => {
    const rollupsDir = join(tempDir, "rollups-clibg");
    const cliLogDir = join(tempDir, "cli-logs-bg");
    await mkdir(cliLogDir, { recursive: true });
    const saltPath = join(tempDir, ".salt-clibg");
    const noUsage = join(tempDir, "no-usage-clibg.jsonl");
    const noOtel = join(tempDir, "no-otel-clibg.jsonl");
    const noBrain = join(tempDir, "no-brain-clibg");
    const noHistory = join(tempDir, "no-history-clibg");
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const logPath = join(cliLogDir, "cli-20261201.log");

    const mkCall = (ts: string, inLen: number, outLen: number) =>
      [
        `${ts} Trajectory formatted, length: ${inLen}`,
        `${ts} Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
        `${ts} LLM response received, length: ${outLen}`,
      ].join("\n");

    await writeFile(
      logPath,
      [
        mkCall("2026-12-01 11:50:00", 400, 100),
        mkCall("2026-12-01 11:50:00", 800, 200),
      ].join("\n") + "\n",
      "utf8",
    );

    const r1 = await queryRollups({
      rollupsDir,
      brainDir: noBrain,
      historyPath: noHistory,
      usageLogPath: noUsage,
      geminiOtelPath: noOtel,
      cliLogDir,
      saltPath,
      granularity: "hourly",
      nowMs,
    });
    expect(r1.summary_totals.requests).toBe(2);

    // Append a 3rd call in the exact same second
    await writeFile(
      logPath,
      [
        mkCall("2026-12-01 11:50:00", 400, 100),
        mkCall("2026-12-01 11:50:00", 800, 200),
        mkCall("2026-12-01 11:50:00", 1200, 300),
      ].join("\n") + "\n",
      "utf8",
    );

    const r2 = await queryRollups({
      rollupsDir,
      brainDir: noBrain,
      historyPath: noHistory,
      usageLogPath: noUsage,
      geminiOtelPath: noOtel,
      cliLogDir,
      saltPath,
      granularity: "hourly",
      nowMs,
    });
    expect(r2.summary_totals.requests).toBe(3);
    expect(r2.summary_totals.uncached_input_tokens).toBe(100 + 200 + 300);
  });

  it("invalidates & wipes legacy/mismatched fingerprint caches cleanly and ignores them in readonly/cost summary", async () => {
    const rollupsDir = join(tempDir, "rollups-fp");
    const usageLogPath = join(tempDir, "usage-fp.jsonl");
    const saltPath = join(tempDir, ".salt");
    const noOtel = join(tempDir, "no-otel-fp.jsonl");
    const nowMs = Date.parse("2026-12-01T12:00:00Z");

    await writeFile(
      usageLogPath,
      JSON.stringify({
        ts: "2026-12-01T10:00:00Z",
        provider: "antigravity",
        product: "agy",
        session_id: "s-fp",
        model: "gemini-4-hydrogen",
        input_tokens: 10_000,
        output_tokens: 1_000,
        auth_mode: "google_oauth",
      }) + "\n",
      "utf8",
    );

    // 1. Seed legacy v2 cache without composite fingerprint + stale daily.json
    await mkdir(join(rollupsDir, "hourly"), { recursive: true });
    await writeFile(
      join(rollupsDir, "daily.json"),
      JSON.stringify({ v: 2, granularity: "daily", updated_at: "2026-12-01T10:00:00Z", buckets: {} }),
      "utf8",
    );
    await writeFile(
      join(rollupsDir, "watermarks.json"),
      JSON.stringify({ v: 2, salt_fingerprint: "legacy", sources: {} }),
      "utf8",
    );
    await writeFile(
      join(rollupsDir, "hourly", "2026-12.json"),
      JSON.stringify({
        v: 2,
        month: "2026-12",
        updated_at: "2026-12-01T10:00:00Z",
        buckets: {
          "2026-12-01T10:00:00Z": [
            {
              product: "agy",
              project_hash: null,
              auth_mode: "google_oauth",
              model: "unknown",
              session_hashes: ["old-session"],
              requests: 99,
              uncached_input_tokens: 999_999,
              cache_read_tokens: 0,
              input_tokens: 999_999,
              output_tokens: 0,
              thinking_tokens: 0,
              total_tokens: 999_999,
              error_count: 0,
              rate_limit_429_count: 0,
              below_kv_cache_threshold_requests: 0,
              estimated_total_usd: 1.0,
              estimated_cache_savings_usd: 0,
            },
          ],
        },
      }),
      "utf8",
    );

    // 2. Readonly readRollupCostSummary must ignore legacy cache completely
    const staleSummary = await readRollupCostSummary({ rollupsDir, nowMs });
    expect(staleSummary.has_cache).toBe(false);
    expect(staleSummary.windows["24h"].total_requests).toBe(0);

    // 3. Readonly queryRollups must bypass legacy cache & compute cleanly in memory
    const roRes = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: noOtel,
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "hourly",
      readonly: true,
      pkgVersion: "0.2.1",
      nowMs,
    });
    expect(roRes.time_series_meta.source).toBe("memory_fallback");
    expect(roRes.summary_totals.requests).toBe(1);
    expect(roRes.cost_breakdown?.by_model_auth.some((r) => r.model === "unknown")).toBe(false);

    // 4. Writable queryRollups wipes legacy daily.json and rebuilds clean hourly + watermarks
    const rwRes = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: noOtel,
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "hourly",
      pkgVersion: "0.2.1",
      nowMs,
    });
    expect(rwRes.time_series_meta.source).toBe("rollups");
    expect(rwRes.summary_totals.requests).toBe(1);
    const rootFiles = await readdir(rollupsDir);
    expect(rootFiles).not.toContain("daily.json");
    expect(rootFiles).toContain("watermarks.json");

    const validSummary = await readRollupCostSummary({ rollupsDir, pkgVersion: "0.2.1", nowMs });
    expect(validSummary.has_cache).toBe(true);
    expect(validSummary.windows["24h"].total_requests).toBe(1);

    // 5. Changing models catalog (modelsFingerprint) invalidates cache and triggers recomputation
    const newCatalog: ModelEntry[] = [
      {
        id: "gemini-4-hydrogen",
        provider: "google",
        api_model_id: "gemini-4-hydrogen",
        display_name: "Gemini 4 Hydrogen",
        family: "Gemini 4",
        lifecycle: "active",
        summary: "Hydrogen",
        specs: {
          context_window_tokens: 1048576,
          max_output_tokens: 65536,
          supports_thinking: true,
          thinking_levels: ["low", "medium", "high"],
          implicit_cache_min_tokens: 4096,
          speed_tier: "fast",
          reasoning_tier: "high",
          modalities_in: ["text"],
          modalities_out: ["text"],
        },
        pricing: {
          input_per_1m_usd: 10.0,
          output_per_1m_usd: 20.0,
          thinking_billed_as_output: true,
        },
        quota_profile: { shared_bucket_cost_tier: "low" },
        best_for: [],
        not_recommended_for: [],
        official_source_urls: [],
      },
    ];
    const invalidatedSummary = await readRollupCostSummary({
      rollupsDir,
      models: newCatalog,
      pkgVersion: "0.2.1",
      nowMs,
    });
    expect(invalidatedSummary.has_cache).toBe(false);

    const recomputed = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: noOtel,
      brainDir: null,
      historyPath: null,
      saltPath,
      models: newCatalog,
      window: "24h",
      granularity: "hourly",
      pkgVersion: "0.2.1",
      nowMs,
    });
    expect(recomputed.summary_totals.estimated_total_usd).toBeCloseTo(0.12, 4);
  });

  it("excludes 0-token unknown lifecycle events from by_model_auth while preserving request & 429 counts", async () => {
    const rollupsDir = join(tempDir, "rollups-zero-unknown");
    const usageLogPath = join(tempDir, "usage-zero-unknown.jsonl");
    const saltPath = join(tempDir, ".salt");
    const noOtel = join(tempDir, "no-otel-zero.jsonl");
    const nowMs = Date.parse("2026-12-01T12:00:00Z");

    await writeFile(
      usageLogPath,
      [
        JSON.stringify({
          ts: "2026-12-01T10:00:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "s-hook",
          model: "unknown",
          input_tokens: 0,
          output_tokens: 0,
          error_code: "429",
          auth_mode: "google_oauth",
        }),
        JSON.stringify({
          ts: "2026-12-01T10:15:00Z",
          provider: "antigravity",
          product: "agy",
          session_id: "s-real",
          model: "gemini-4-hydrogen",
          input_tokens: 1000,
          output_tokens: 200,
          auth_mode: "google_oauth",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res = await queryRollups({
      rollupsDir,
      usageLogPath,
      geminiOtelPath: noOtel,
      brainDir: null,
      historyPath: null,
      saltPath,
      window: "24h",
      granularity: "hourly",
      nowMs,
    });

    expect(res.summary_totals.requests).toBe(2);
    expect(res.summary_totals.rate_limit_429_count).toBe(1);
    expect(res.cost_breakdown?.total_requests).toBe(2);
    expect(res.cost_breakdown?.rate_limit_429_count).toBe(1);
    expect(res.cost_breakdown?.by_model_auth).toHaveLength(1);
    expect(res.cost_breakdown?.by_model_auth[0]?.model).toBe("gemini-4-hydrogen");
  });
});
