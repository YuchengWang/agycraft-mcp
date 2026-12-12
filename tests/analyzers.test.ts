import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import type { UsageRecord } from "../src/collectors/agy-hook.js";
import type { DiagnosisSnapshot, ModelsSnapshot, NormalizationRules } from "../src/types.js";
import {
  analyzeTokenWindow,
  estimateTokenCosts,
  findModelEntry,
  findModelPricing,
  isZeroTokenUnknownLifecycleEvent,
  normalizeModelId,
  normalizeModelInfo,
} from "../src/analyzers/token-window.js";
import { analyzeAntipatterns } from "../src/analyzers/antipatterns.js";
import { diagnoseError } from "../src/analyzers/error-diagnoser.js";
import { computeResetCountdown } from "../src/analyzers/countdown.js";

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    v: 1,
    ts: "2026-11-26T02:00:00.000Z",
    provider: "antigravity",
    product: "agy",
    session_hash: "a1b2c3d4e5f6",
    model: "gemini-4-neon",
    input_tokens: 10000,
    output_tokens: 2000,
    context_used_pct: 30,
    tool_calls: 1,
    turn_index: 5,
    error_code: null,
    ...overrides,
  };
}

describe("Analyzers", () => {
  const nowMs = Date.parse("2026-11-26T03:00:00.000Z");

  it("computes 5h token window stats and Thinking output cost share", () => {
    const records: UsageRecord[] = [
      makeRecord({ input_tokens: 2000, output_tokens: 3000, model: "gemini-4-neon" }),
      makeRecord({ input_tokens: 3000, output_tokens: 2500, model: "gemini-4-neon" }),
      makeRecord({ input_tokens: 10000, output_tokens: 500, model: "gemini-4-hydrogen" }),
    ];

    const res = analyzeTokenWindow(records, { window: "5h", nowMs });
    expect(res.data_mode).toBe("exact_token_logs");
    expect(res.usage_note).toBeUndefined();
    expect(res.record_count).toBe(3);
    expect(res.total_input_tokens).toBe(15000);
    expect(res.total_output_tokens).toBe(6000);
    expect(res.below_kv_cache_threshold_requests).toBe(2);
    expect(res.thinking_cost_estimate.output_cost_share_pct).toBeGreaterThan(50);
  });

  it("reports hook_events_without_tokens and non-misleading guidance when records lack token counts", () => {
    const records: UsageRecord[] = [
      makeRecord({ model: "unknown", input_tokens: 0, output_tokens: 0 }),
      makeRecord({ model: "unknown", input_tokens: 0, output_tokens: 0 }),
    ];

    const res = analyzeTokenWindow(records, { window: "5h", nowMs });
    expect(res.record_count).toBe(2);
    expect(res.total_tokens).toBe(0);
    expect(res.data_mode).toBe("hook_events_without_tokens");
    expect(res.below_kv_cache_threshold_requests).toBe(0);
    expect(res.usage_note).toContain("without token or model fields");
  });

  it("detects snowball, heavy model mismatch, Thinking downgrade, cache miss, and infinite loop", () => {
    const records: UsageRecord[] = Array.from({ length: 6 }, (_, i) =>
      makeRecord({
        ts: new Date(nowMs - i * 60_000).toISOString(),
        model: "gemini-4-neon",
        input_tokens: 2500,
        output_tokens: 200,
        tool_calls: 1,
        turn_index: 22 + i,
        context_used_pct: 78,
      }),
    );

    const report = analyzeAntipatterns(records, {
      window: "24h",
      nowMs,
      transcriptMeta: {
        total_steps: 40,
        user_turns: 3,
        assistant_turns: 15,
        tool_call_count: 18,
        tool_error_count: 6,
        max_consecutive_tool_failures: 5,
        consecutive_failure_tool_type: "run_command",
        has_compact_event: false,
        steps_since_last_compact: 40,
        loop_detected: true,
      },
    });

    const categories = report.recommendations.map((r) => r.category);
    expect(categories).toContain("long_session_snowball");
    expect(categories).toContain("heavy_model_mismatch");
    expect(categories).toContain("infinite_loop_warning");
    expect(report.healthy).toBe(false);
  });

  it("does not emit long_session_snowball for hook events lacking turn/context/token telemetry", () => {
    const records: UsageRecord[] = Array.from({ length: 30 }, (_, i) =>
      makeRecord({
        ts: new Date(nowMs - i * 60_000).toISOString(),
        model: "unknown",
        input_tokens: 0,
        output_tokens: 0,
        turn_index: 0,
        context_used_pct: null,
      }),
    );

    const report = analyzeAntipatterns(records, { window: "24h", nowMs });
    expect(report.analyzed_records).toBe(30);
    expect(report.recommendations.map((r) => r.category)).not.toContain(
      "long_session_snowball",
    );
    expect(report.healthy).toBe(true);
    expect(report.note).toContain("transcript_path");
  });

  it("omits 0% context utilization when context_used_pct is null and tailors snowball guidance for high KV cache hit rates", () => {
    const highCacheRecords: UsageRecord[] = Array.from({ length: 25 }, (_, i) =>
      makeRecord({
        ts: new Date(nowMs - i * 60_000).toISOString(),
        model: "gemini-4-hydrogen-medium",
        input_tokens: 6000,
        cache_read_tokens: 174_000,
        output_tokens: 400,
        turn_index: 50 + i,
        context_used_pct: null,
      }),
    );

    const highCacheReport = analyzeAntipatterns(highCacheRecords, {
      window: "24h",
      authContext: { active_auth_mode: "google_oauth", has_mixed_auth: false },
      nowMs,
    });
    const snowballHigh = highCacheReport.recommendations.find(
      (r) => r.category === "long_session_snowball",
    );
    expect(snowballHigh).toBeDefined();
    expect(snowballHigh?.evidence).not.toContain("0% context utilization");
    expect(snowballHigh?.evidence).toContain("context % unavailable");
    expect(snowballHigh?.evidence).toContain("~180K input tokens/req");
    expect(snowballHigh?.action).toContain("150K–200K");
    expect(snowballHigh?.action).toContain("avoid mechanical `/compact`");
    expect(snowballHigh?.estimated_savings_pct).toBe("15–30%");
    expect(highCacheReport.executive_summary).toContain("API-equivalent shadow cost saved");

    const lowCacheRecords: UsageRecord[] = Array.from({ length: 25 }, (_, i) =>
      makeRecord({
        ts: new Date(nowMs - i * 60_000).toISOString(),
        model: "gemini-4-hydrogen-medium",
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 400,
        turn_index: 25 + i,
        context_used_pct: null,
      }),
    );
    const lowCacheReport = analyzeAntipatterns(lowCacheRecords, {
      window: "24h",
      nowMs,
    });
    const snowballLow = lowCacheReport.recommendations.find(
      (r) => r.category === "long_session_snowball",
    );
    expect(snowballLow?.estimated_savings_pct).toBe("35–60%");
    expect(snowballLow?.action).toContain("every 12–15 turns");
  });

  it("diagnoses all 5 fault domains plus Structured Output and Function Calling", () => {
    const cases = [
      { text: "HTTP 429 RESOURCE_EXHAUSTED limit: 0", expectedDomain: "quota" },
      { text: "403 Permission Denied ACCESS_TOKEN_TYPE_UNSUPPORTED", expectedDomain: "auth" },
      { text: "503 No capacity DEADLINE_EXCEEDED", expectedDomain: "capacity" },
      { text: "MCP Disconnected EADDRINUSE httpUrl mismatch", expectedDomain: "mcp" },
      { text: "Error: UNABLE_TO_GET_ISSUER_CERT_LOCALLY", expectedDomain: "network" },
      { text: "INVALID_ARGUMENT: response_schema nesting depth too many states", expectedDomain: "protocol" },
      { text: "INVALID_ARGUMENT: missing thought_signature on function_call", expectedDomain: "protocol" },
    ];

    for (const c of cases) {
      const res = diagnoseError({ errorText: c.text, nowMs });
      expect(res.matched).toBe(true);
      expect(res.domain).toBe(c.expectedDomain);
      expect(res.commands.length).toBeGreaterThan(0);
      expect(res.verify_command.length).toBeGreaterThan(0);
      expect(res.dont_dos.length).toBeGreaterThan(0);
      expect(res.deep_link).toMatch(/^https:\/\/yuchengwang\.github\.io\/modelcraft-data\/fix\//);
    }
  });

  it("matches all 8 diagnosis.json rules without priority collisions plus unknown fallback", () => {
    const diagSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const matrix = [
      { text: "HTTP 429 RESOURCE_EXHAUSTED limit: 0", expectedId: "google-429-desync" },
      { text: "weekly cap reached quotaMetric exhausted", expectedId: "google-weekly-cap" },
      { text: "403 Permission Denied ACCESS_TOKEN_TYPE_UNSUPPORTED", expectedId: "google-403-auth-mismatch" },
      { text: "503 No capacity DEADLINE_EXCEEDED", expectedId: "google-503-504-stall" },
      { text: "MCP Disconnected EADDRINUSE httpUrl mismatch", expectedId: "agy-mcp-disconnected" },
      { text: "Error: UNABLE_TO_GET_ISSUER_CERT_LOCALLY", expectedId: "agy-ssl-proxy" },
      { text: "INVALID_ARGUMENT: response_schema nesting depth too many states", expectedId: "google-structured-output-schema" },
      { text: "function_call thought_signature missing INVALID_ARGUMENT", expectedId: "google-function-calling-state" },
    ];

    for (const c of matrix) {
      const res = diagnoseError({
        errorText: c.text,
        diagnosisEntries: diagSnap.entries,
        nowMs,
      });
      expect(res.matched).toBe(true);
      expect(res.diagnosis_id).toBe(c.expectedId);
    }

    const unknown = diagnoseError({
      errorText: "completely unrecognized custom error xyz123",
      diagnosisEntries: diagSnap.entries,
      nowMs,
    });
    expect(unknown.matched).toBe(false);
    expect(unknown.diagnosis_id).toBe("unclassified");
    expect(unknown.domain).toBe("unknown");

    const bigQuerySchemaErr = diagnoseError({
      errorText: "400 INVALID_ARGUMENT: Provided Schema does not match Table",
      diagnosisEntries: diagSnap.entries,
      nowMs,
    });
    expect(bigQuerySchemaErr.matched).toBe(false);
    expect(bigQuerySchemaErr.diagnosis_id).toBe("unclassified");
  });

  it("distinguishes 429 false exhaustion desync from real cap using local 5h usage", () => {
    const lowUsage = [makeRecord({ input_tokens: 2000, output_tokens: 500 })];
    const desyncRes = diagnoseError({
      errorText: "429 RESOURCE_EXHAUSTED",
      localRecords: lowUsage,
      nowMs,
    });
    expect(desyncRes.attribution).toContain("FALSE EXHAUSTION");

    const highUsage = [makeRecord({ input_tokens: 900_000, output_tokens: 100_000 })];
    const realCapRes = diagnoseError({
      errorText: "429 RESOURCE_EXHAUSTED",
      localRecords: highUsage,
      nowMs,
    });
    expect(realCapRes.attribution).toContain("REAL QUOTA CAP");
  });

  it("computes PT midnight and rolling 5h/7d reset countdowns", () => {
    const now = new Date("2026-11-26T04:00:00.000Z"); // 20:00 PST -> 4h until PT midnight
    const cd = computeResetCountdown({
      now,
      timezone: "UTC",
      oldestEventIn5hMs: now.getTime() - 2 * 3600 * 1000,
      oldestEventIn7dMs: now.getTime() - 24 * 3600 * 1000,
    });

    expect(cd.pt_midnight.remaining_seconds).toBeGreaterThanOrEqual(3 * 3600);
    expect(cd.pt_midnight.remaining_seconds).toBeLessThanOrEqual(5 * 3600);
    expect(cd.rolling_5h.remaining_seconds).toBe(3 * 3600);
    expect(cd.rolling_5h.is_local_estimate).toBe(true);
    expect(cd.rolling_5h.estimate_note).toContain("earliest local event timestamp");
    expect(cd.rolling_7d.remaining_seconds).toBe(6 * 86400);
    expect(cd.rolling_7d.is_local_estimate).toBe(true);
    expect(cd.rolling_7d.estimate_note).toContain("official remaining quota percentages");
  });

  it("matches MCP -32000, UNABLE_TO_VERIFY_LEAF_SIGNATURE, and spaced function call/response parts", () => {
    const diagSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const newCases = [
      {
        text: "MCP error -32000: Connection closed",
        expectedDomain: "mcp",
        expectedId: "agy-mcp-disconnected",
      },
      {
        text: "FetchError: request to https://generativelanguage.googleapis.com failed, reason: UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        expectedDomain: "network",
        expectedId: "agy-ssl-proxy",
      },
      {
        text: "400 INVALID_ARGUMENT: Please ensure that the number of function response parts is equal to the number of function call parts",
        expectedDomain: "protocol",
        expectedId: "google-function-calling-state",
      },
    ];

    for (const c of newCases) {
      const res = diagnoseError({
        errorText: c.text,
        diagnosisEntries: diagSnap.entries,
        nowMs,
      });
      expect(res.matched).toBe(true);
      expect(res.domain).toBe(c.expectedDomain);
      expect(res.diagnosis_id).toBe(c.expectedId);
    }

    const bigQuerySchemaErr = diagnoseError({
      errorText: "400 INVALID_ARGUMENT: Provided Schema does not match Table",
      diagnosisEntries: diagSnap.entries,
      nowMs,
    });
    expect(bigQuerySchemaErr.matched).toBe(false);
    expect(bigQuerySchemaErr.diagnosis_id).toBe("unclassified");
  });

  it("detects missing .geminiignore when hasGeminiIgnore is false", () => {
    const report = analyzeAntipatterns([], {
      window: "24h",
      hasGeminiIgnore: false,
      nowMs,
    });
    expect(report.healthy).toBe(false);
    expect(report.recommendations.map((r) => r.category)).toContain("missing_geminiignore");
  });

  it("filters analyzeTokenWindow by scope (global vs project), auth_mode, and reports unattributed exclusions", () => {
    const records: UsageRecord[] = [
      makeRecord({
        session_hash: "sess_proj_a",
        project_hash: "aaaa11112222",
        auth_mode: "google_oauth",
        input_tokens: 10000,
        output_tokens: 1000,
      }),
      makeRecord({
        session_hash: "sess_proj_b",
        project_hash: "bbbb33334444",
        auth_mode: "gcp_adc",
        input_tokens: 5000,
        output_tokens: 500,
      }),
      makeRecord({
        session_hash: "sess_subagent",
        project_hash: null,
        auth_mode: "google_oauth",
        input_tokens: 2000,
        output_tokens: 200,
      }),
    ];

    const globalRes = analyzeTokenWindow(records, { window: "5h", nowMs, scope: "global" });
    expect(globalRes.scope).toBe("global");
    expect(globalRes.record_count).toBe(3);
    expect(globalRes.total_input_tokens).toBe(17000);

    const projectRes = analyzeTokenWindow(records, {
      window: "5h",
      nowMs,
      scope: "project",
      projectHash: "aaaa11112222",
    });
    expect(projectRes.scope).toBe("project");
    expect(projectRes.project_hash).toBe("aaaa11112222");
    expect(projectRes.record_count).toBe(1);
    expect(projectRes.total_input_tokens).toBe(10000);
    expect(projectRes.unattributed_sessions_excluded).toBe(1);
    expect(projectRes.unattributed_sessions_note).toContain("excluded from project scope");

    const adcOnly = analyzeTokenWindow(records, {
      window: "5h",
      nowMs,
      authMode: "gcp_adc",
    });
    expect(adcOnly.auth_mode_filter).toBe("gcp_adc");
    expect(adcOnly.record_count).toBe(1);
    expect(adcOnly.total_input_tokens).toBe(5000);
  });

  it("splits KV cache tokens, avoids false cold-start on high-cache-hit requests, and supports 30d/all windows", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const records: UsageRecord[] = [
      // High cache-hit request: small uncached (500) + large cache_read (15000) -> NOT cold start
      makeRecord({
        ts: "2026-12-15T11:00:00Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 500,
        cache_read_tokens: 15000,
        output_tokens: 400,
      }),
      // True cold start: total input 1200 < 4096 and cache_read === 0
      makeRecord({
        ts: "2026-12-15T11:30:00Z",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 1200,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
      // 20 days ago -> included in 30d and all, excluded in 7d
      makeRecord({
        ts: "2026-11-25T11:00:00Z",
        model: "gemini-3.8-flash",
        input_tokens: 6000,
        cache_read_tokens: 6000,
        output_tokens: 300,
      }),
    ];

    const res5h = analyzeTokenWindow(records, {
      window: "5h",
      activeAuthMode: "google_oauth",
      nowMs,
    });
    expect(res5h.record_count).toBe(2);
    expect(res5h.total_uncached_input_tokens).toBe(1700);
    expect(res5h.total_cache_read_tokens).toBe(15000);
    expect(res5h.total_input_tokens).toBe(16700);
    expect(res5h.total_tokens).toBe(16700 + 600);
    expect(res5h.cache_hit_rate_pct).toBe(89.8);
    expect(res5h.below_kv_cache_threshold_requests).toBe(1);
    expect(res5h.thinking_cost_estimate.estimated_cache_savings_usd).toBeGreaterThan(0);
    expect(res5h.thinking_cost_estimate.note).toContain("API-equivalent shadow cost");

    const res30d = analyzeTokenWindow(records, { window: "30d", nowMs });
    expect(res30d.record_count).toBe(3);

    const resAll = analyzeTokenWindow(records, { window: "all", nowMs });
    expect(resAll.record_count).toBe(3);
  });

  it("detects low_kv_cache_efficiency, peak_window_misalignment, and filters antipatterns by project scope", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const records: UsageRecord[] = [
      makeRecord({
        ts: "2026-12-15T08:10:00Z",
        session_hash: "s1",
        project_hash: "proj11112222",
        input_tokens: 10000,
        cache_read_tokens: 1000,
        output_tokens: 300,
        turn_index: 1,
        error_code: "429",
      }),
      makeRecord({
        ts: "2026-12-15T08:20:00Z",
        session_hash: "s1",
        project_hash: "proj11112222",
        input_tokens: 12000,
        cache_read_tokens: 1000,
        output_tokens: 300,
        turn_index: 3,
      }),
      makeRecord({
        ts: "2026-12-15T08:30:00Z",
        session_hash: "s1",
        project_hash: "proj11112222",
        input_tokens: 14000,
        cache_read_tokens: 1000,
        output_tokens: 300,
        turn_index: 5,
      }),
      makeRecord({
        ts: "2026-12-15T09:10:00Z",
        session_hash: "s1",
        project_hash: "proj11112222",
        input_tokens: 16000,
        cache_read_tokens: 1000,
        output_tokens: 300,
        turn_index: 6,
      }),
      makeRecord({
        ts: "2026-12-15T10:10:00Z",
        session_hash: "s1",
        project_hash: "proj11112222",
        input_tokens: 8000,
        cache_read_tokens: 500,
        output_tokens: 200,
        turn_index: 7,
      }),
      makeRecord({
        ts: "2026-12-15T11:10:00Z",
        session_hash: "s2",
        project_hash: "other9999888",
        input_tokens: 2000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ];

    const report = analyzeAntipatterns(records, {
      window: "24h",
      scope: "project",
      projectHash: "proj11112222",
      nowMs,
      hourlyBuckets: [
        { bucket: "2026-12-15T08:00:00Z", total_tokens: 40000, rate_limit_429_count: 1 },
        { bucket: "2026-12-15T09:00:00Z", total_tokens: 17300, rate_limit_429_count: 0 },
        { bucket: "2026-12-15T10:00:00Z", total_tokens: 8700, rate_limit_429_count: 0 },
        { bucket: "2026-12-15T02:00:00Z", total_tokens: 1000, rate_limit_429_count: 0 },
      ],
    });

    expect(report.scope).toBe("project");
    expect(report.analyzed_records).toBe(5);
    const categories = report.recommendations.map((r) => r.category);
    expect(categories).toContain("low_kv_cache_efficiency");
    expect(categories).toContain("peak_window_misalignment");
  });

  it("excludes external GCP data-plane 403 errors (BigQuery/GCS) from google-403-auth-mismatch while keeping Gemini/AGY 403 auth matches", () => {
    const snapshot = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const bqErr = diagnoseError({
      errorText:
        "Access Denied: BigQuery BigQuery: Permission denied while getting Drive credentials for dataset analytics_prod (403 Forbidden) [PERMISSION_DENIED]",
      diagnosisEntries: snapshot.entries,
    });
    expect(bqErr.matched).toBe(false);
    expect(bqErr.diagnosis_id).toBe("unclassified");
    expect(bqErr.confidence).toBe("low");

    const gcsErr = diagnoseError({
      errorText:
        "403 Permission Denied: storage.objects.get denied on gs://my-data-bucket/export.parquet",
      diagnosisEntries: snapshot.entries,
    });
    expect(gcsErr.matched).toBe(false);
    expect(gcsErr.diagnosis_id).toBe("unclassified");

    const geminiAuthErr = diagnoseError({
      errorText:
        "403 Permission Denied: cloudaicompanion.googleapis.com denied — ACCESS_TOKEN_TYPE_UNSUPPORTED for Gemini CLI",
      diagnosisEntries: snapshot.entries,
    });
    expect(geminiAuthErr.matched).toBe(true);
    expect(geminiAuthErr.diagnosis_id).toBe("google-403-auth-mismatch");
    expect(geminiAuthErr.confidence).toBe("high");

    const vertexErr = diagnoseError({
      errorText:
        "403 PERMISSION_DENIED: aiplatform.googleapis.com API_KEY_INVALID for project",
      diagnosisEntries: snapshot.entries,
    });
    expect(vertexErr.matched).toBe(true);
    expect(vertexErr.diagnosis_id).toBe("google-403-auth-mismatch");
  });

  it("matches gcp-vertex-api-disabled ahead of generic 403-auth-mismatch", () => {
    const snapshot = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const apiDisabled = diagnoseError({
      errorText:
        "403 PERMISSION_DENIED: Vertex AI API has not been used in project 123456 before or it is disabled (SERVICE_DISABLED) on aiplatform.googleapis.com",
      diagnosisEntries: snapshot.entries,
    });
    expect(apiDisabled.matched).toBe(true);
    expect(apiDisabled.diagnosis_id).toBe("gcp-vertex-api-disabled");
    expect(apiDisabled.domain).toBe("auth");
    expect(apiDisabled.confidence).toBe("high");
    expect(
      apiDisabled.commands.some((c) =>
        c.command.includes("gcloud services enable aiplatform.googleapis.com"),
      ),
    ).toBe(true);

    const companionDisabled = diagnoseError({
      errorText:
        "403 PERMISSION_DENIED: cloudaicompanion.googleapis.com has not been used in project demo-proj before or it is disabled.",
      diagnosisEntries: snapshot.entries,
    });
    expect(companionDisabled.matched).toBe(true);
    expect(companionDisabled.diagnosis_id).toBe("gcp-vertex-api-disabled");
  });

  it("matches gcp-adc-expired ahead of generic 403-auth-mismatch", () => {
    const snapshot = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const adcExpired = diagnoseError({
      errorText:
        "403 PERMISSION_DENIED: Getting metadata from plugin failed with error: invalid_grant (reauth related error) - Refreshing credentials failed; run gcloud auth application-default login",
      diagnosisEntries: snapshot.entries,
    });
    expect(adcExpired.matched).toBe(true);
    expect(adcExpired.diagnosis_id).toBe("gcp-adc-expired");
    expect(adcExpired.domain).toBe("auth");
    expect(adcExpired.confidence).toBe("high");
    expect(
      adcExpired.commands.some((c) =>
        c.command.includes("gcloud auth application-default login"),
      ),
    ).toBe(true);
  });

  it("matches gcp-vertex-iam-or-location ahead of generic 403-auth-mismatch", () => {
    const snapshot = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const iamOrLocation = diagnoseError({
      errorText:
        "403 PERMISSION_DENIED: Permission 'aiplatform.endpoints.predict' denied on resource (roles/aiplatform.user required) or Publisher Model not found in location us-east9",
      diagnosisEntries: snapshot.entries,
    });
    expect(iamOrLocation.matched).toBe(true);
    expect(iamOrLocation.diagnosis_id).toBe("gcp-vertex-iam-or-location");
    expect(iamOrLocation.domain).toBe("auth");
    expect(iamOrLocation.confidence).toBe("high");
  });

  it("matches gcp-vpc-sc-blocked ahead of generic 403-auth-mismatch and keeps BigQuery/cloudaicompanion regressions", () => {
    const snapshot = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/diagnosis.json"), "utf8"),
    ) as DiagnosisSnapshot;

    const vpcSc = diagnoseError({
      errorText:
        "403 PERMISSION_DENIED: Request is prohibited by organization's policy. vpcServiceControlsUniqueIdentifier: abc123xyz (VPC Service Controls)",
      diagnosisEntries: snapshot.entries,
    });
    expect(vpcSc.matched).toBe(true);
    expect(vpcSc.diagnosis_id).toBe("gcp-vpc-sc-blocked");
    expect(vpcSc.domain).toBe("network");
    expect(vpcSc.confidence).toBe("high");

    // Regression: BigQuery 403 remains unclassified; generic cloudaicompanion 403 still hits google-403-auth-mismatch
    const bqRegression = diagnoseError({
      errorText:
        "Access Denied: BigQuery BigQuery: Permission denied for table prod.events (403 Forbidden) [PERMISSION_DENIED]",
      diagnosisEntries: snapshot.entries,
    });
    expect(bqRegression.matched).toBe(false);
    expect(bqRegression.diagnosis_id).toBe("unclassified");

    const genericCloudaicompanion = diagnoseError({
      errorText:
        "403 Permission Denied: cloudaicompanion.googleapis.com denied — ACCESS_TOKEN_TYPE_UNSUPPORTED",
      diagnosisEntries: snapshot.entries,
    });
    expect(genericCloudaicompanion.matched).toBe(true);
    expect(genericCloudaicompanion.diagnosis_id).toBe("google-403-auth-mismatch");
  });

  it("computes behavior_summary, project_share_of_global_pct, timezone-aware peak_hours, and executive_summary", () => {
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const records: UsageRecord[] = [
      // Project A: 2 flash (low) + 1 neon (high) across 4 distinct UTC hours
      makeRecord({
        ts: "2026-12-15T01:15:00Z", // Asia/Shanghai 09:00
        model: "gemini-3.8-flash",
        project_hash: "projA1111222",
        input_tokens: 2000,
        cache_read_tokens: 6000,
        output_tokens: 500,
      }),
      makeRecord({
        ts: "2026-12-15T02:20:00Z", // Asia/Shanghai 10:00
        model: "gemini-3.8-flash",
        project_hash: "projA1111222",
        input_tokens: 1000,
        cache_read_tokens: 3000,
        output_tokens: 300,
      }),
      makeRecord({
        ts: "2026-12-15T03:30:00Z", // Asia/Shanghai 11:00
        model: "gemini-4-neon-high",
        project_hash: "projA1111222",
        input_tokens: 4000,
        cache_read_tokens: 4000,
        output_tokens: 1000,
      }),
      makeRecord({
        ts: "2026-12-15T04:10:00Z", // Asia/Shanghai 12:00 (lowest)
        model: "custom-medium-model",
        project_hash: "projA1111222",
        input_tokens: 500,
        cache_read_tokens: 500,
        output_tokens: 100,
      }),
      // Project B: 10000 tokens in same window
      makeRecord({
        ts: "2026-12-15T05:00:00Z",
        model: "gemini-4-neon-high",
        project_hash: "projB9999888",
        input_tokens: 8000,
        cache_read_tokens: 0,
        output_tokens: 2000,
      }),
    ];

    const globalReport = analyzeAntipatterns(records, {
      window: "7d",
      scope: "global",
      timezone: "Asia/Shanghai",
      authContext: { active_auth_mode: "google_oauth", has_mixed_auth: true },
      nowMs,
    });

    expect(globalReport.behavior_summary.project_share_of_global_pct).toBeNull();
    expect(globalReport.behavior_summary.auth_context).toEqual({
      active_auth_mode: "google_oauth",
      has_mixed_auth: true,
    });
    expect(globalReport.behavior_summary.top_models.length).toBe(3);
    expect(globalReport.behavior_summary.top_models[0]).toHaveProperty("token_share_pct");
    expect(globalReport.behavior_summary.top_models[0]).not.toHaveProperty("share_pct");
    expect(globalReport.behavior_summary.peak_hours.length).toBe(3);
    // Asia/Shanghai (+8): 05:00Z -> 13:00, 03:30Z -> 11:00, 01:15Z -> 09:00
    expect(globalReport.behavior_summary.peak_hours.map((p) => p.bucket)).toEqual([
      "2026-12-15T13:00:00",
      "2026-12-15T11:00:00",
      "2026-12-15T09:00:00",
    ]);
    expect(globalReport.executive_summary).toContain("7d global summary:");
    expect(globalReport.executive_summary).toContain("KV cache hit rate");

    const projectReport = analyzeAntipatterns(records, {
      window: "7d",
      scope: "project",
      projectHash: "projA1111222",
      timezone: "Asia/Shanghai",
      authContext: { active_auth_mode: "google_oauth", has_mixed_auth: false },
      nowMs,
    });

    // projA total = (2000+6000+500) + (1000+3000+300) + (4000+4000+1000) + (500+500+100) = 22900
    // global total = 22900 + 10000 = 32900 -> 69.6%
    expect(projectReport.behavior_summary.project_share_of_global_pct).toBe(69.6);
    expect(projectReport.behavior_summary.avg_input_tokens_per_request).toBe(
      Math.round(21000 / 4),
    );
    expect(projectReport.behavior_summary.cache_hit_rate_pct).toBe(64.3);
    expect(projectReport.behavior_summary.estimated_cache_savings_usd).toBeGreaterThan(0);
    expect(projectReport.behavior_summary.light_model_request_share_pct).toBe(50);
    expect(projectReport.behavior_summary.heavy_model_request_share_pct).toBe(25);
    expect(projectReport.behavior_summary.peak_hours.map((p) => p.bucket)).toEqual([
      "2026-12-15T11:00:00",
      "2026-12-15T09:00:00",
      "2026-12-15T10:00:00",
    ]);
    expect(projectReport.behavior_summary.peak_hours[0]).toEqual({
      bucket: "2026-12-15T11:00:00",
      requests: 1,
      total_tokens: 9000,
      cache_hit_rate_pct: 50,
    });
    expect(projectReport.healthy).toBe(true);
    expect(projectReport.executive_summary).toContain("69.6% of global volume");
    expect(projectReport.executive_summary).toContain("Status: healthy");
  });

  it("uses calibrated Vertex AI pricing ($1.50/$7.50, $0.15 cached 10%) for gemini-3.8-flash", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots", "models.json"), "utf8"),
    ) as ModelsSnapshot;

    const cost = estimateTokenCosts(
      {
        model: "gemini-3.8-flash",
        uncachedInputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        outputTokens: 1_000_000,
      },
      modelsSnap.models,
    );

    expect(cost.pricing.input).toBe(1.5);
    expect(cost.pricing.cachedInput).toBe(0.15);
    expect(cost.pricing.output).toBe(7.5);
    expect(cost.inputUsd).toBeCloseTo(1.65, 6);
    expect(cost.cacheSavingsUsd).toBeCloseTo(1.35, 6);
    expect(cost.outputUsd).toBeCloseTo(7.5, 6);
    expect(cost.totalUsd).toBeCloseTo(9.15, 6);
  });

  it("prevents generic Flash codename from intercepting historical gemini-2.0/3.5/3.7-flash models", () => {
    const makeFixtureModel = (
      overrides: Partial<ModelsSnapshot["models"][number]> &
        Pick<ModelsSnapshot["models"][number], "id" | "provider">,
    ): ModelsSnapshot["models"][number] => ({
      api_model_id: overrides.id,
      display_name: overrides.id,
      family: "Gemini",
      lifecycle: "active",
      summary: `${overrides.id} fixture`,
      specs: {
        context_window_tokens: 1_000_000,
        max_output_tokens: 65_536,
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
        shared_bucket_cost_tier: "low",
      },
      best_for: [],
      not_recommended_for: [],
      official_source_urls: [],
      ...overrides,
    });

    const fixtureModels: ModelsSnapshot["models"] = [
      makeFixtureModel({
        id: "gemini-3.8-flash",
        provider: "google",
        aliases: ["gemini-3-8-flash", "MODEL_TIER_FLASH"],
        codename: "Flash",
        lifecycle: "deprecated",
        replacement_model_id: "gemini-4-hydrogen",
      }),
      makeFixtureModel({
        id: "gemini-2.0-flash",
        provider: "google",
        aliases: ["gemini-2-0-flash"],
        codename: "2.0 Flash",
        lifecycle: "removed",
        replacement_model_id: "gemini-3.5-flash-lite",
        pricing: {
          input_per_1m_usd: 0.1,
          output_per_1m_usd: 0.4,
          cached_input_per_1m_usd: 0.025,
          thinking_billed_as_output: false,
        },
      }),
      makeFixtureModel({
        id: "gemini-2.0-flash-lite",
        provider: "google",
        aliases: ["gemini-2-0-flash-lite"],
        lifecycle: "removed",
        pricing: {
          input_per_1m_usd: 0.075,
          output_per_1m_usd: 0.3,
          cached_input_per_1m_usd: 0.01875,
          thinking_billed_as_output: false,
        },
      }),
      makeFixtureModel({
        id: "gemini-1.5-pro",
        provider: "google",
        aliases: ["gemini-1-5-pro"],
        lifecycle: "removed",
        pricing: {
          input_per_1m_usd: 1.25,
          output_per_1m_usd: 5.0,
          cached_input_per_1m_usd: 0.3125,
          thinking_billed_as_output: false,
        },
      }),
      makeFixtureModel({
        id: "gemini-4-neon",
        provider: "google",
        codename: "Neon",
      }),
      makeFixtureModel({
        id: "gemini-4-hydrogen",
        provider: "google",
        aliases: ["agy-hydrogen"],
        codename: "Hydrogen",
      }),
    ];

    for (const histModel of ["gemini-3.5-flash", "gemini-3.7-flash"]) {
      expect(findModelEntry(histModel, fixtureModels)).toBeUndefined();
      const pricing = findModelPricing(histModel, fixtureModels);
      expect(pricing.input).toBe(0.3);
      expect(pricing.cachedInput).toBe(0.075);
      expect(pricing.output).toBe(2.5);
    }

    expect(findModelEntry("gemini-2.0-flash", fixtureModels)?.id).toBe("gemini-2.0-flash");
    expect(findModelEntry("gemini-4-neon-high", fixtureModels)?.id).toBe("gemini-4-neon");
    expect(findModelEntry("agy-hydrogen-low", fixtureModels)?.id).toBe("gemini-4-hydrogen");

    const flashLitePricing = findModelPricing("gemini-2.0-flash-lite", fixtureModels);
    expect(flashLitePricing.input).toBe(0.075);
    expect(flashLitePricing.output).toBe(0.3);

    const legacyProPricing = findModelPricing("gemini-1.5-pro", fixtureModels);
    expect(legacyProPricing.input).toBe(1.25);
    expect(legacyProPricing.output).toBe(5.0);
  });

  it("matches official Claude catalog pricing for claude-sonnet-5-5-medium instead of DEFAULT_PRICING", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots", "models.json"), "utf8"),
    ) as ModelsSnapshot;

    expect(findModelEntry("claude-sonnet-5-5-medium", modelsSnap.models)?.id).toBe(
      "claude-sonnet-5-5",
    );
    const sonnetPricing = findModelPricing("claude-sonnet-5-5-medium", modelsSnap.models);
    expect(sonnetPricing).toEqual({
      input: 3.0,
      cachedInput: 0.3,
      output: 15.0,
      tier: "medium",
    });

    const opusPricing = findModelPricing("claude-opus-4-6", modelsSnap.models);
    expect(opusPricing).toEqual({
      input: 15.0,
      cachedInput: 1.5,
      output: 75.0,
      tier: "high",
    });

    const haikuPricing = findModelPricing("claude-haiku-4-5", modelsSnap.models);
    expect(haikuPricing).toEqual({
      input: 0.8,
      cachedInput: 0.08,
      output: 4.0,
      tier: "low",
    });
  });

  it("retains deprecated gemini-3.8-flash pricing ($1.50/$7.50/$0.15) for historical token analysis", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots", "models.json"), "utf8"),
    ) as ModelsSnapshot;

    const entry = findModelEntry("gemini-3.8-flash", modelsSnap.models);
    expect(entry?.id).toBe("gemini-3.8-flash");
    expect(entry?.lifecycle).toBe("deprecated");

    const pricing = findModelPricing("gemini-3.8-flash", modelsSnap.models);
    expect(pricing.input).toBe(1.5);
    expect(pricing.cachedInput).toBe(0.15);
    expect(pricing.output).toBe(7.5);
  });

  it("normalizeModelId & normalizeModelInfo handle 4-step canonicalization and placeholder isolation", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots", "models.json"), "utf8"),
    ) as ModelsSnapshot;
    const catalog = modelsSnap.models;

    expect(normalizeModelId("MODEL_TIER_FLASH_LITE", catalog)).toBe("gemini-3.5-flash-lite");
    expect(normalizeModelId("sir_flash_lite", catalog)).toBe("gemini-3.5-flash-lite");
    expect(normalizeModelId("MODEL_TIER_FLASH", catalog)).toBe("gemini-3.8-flash");
    expect(normalizeModelId("agy-hydrogen", catalog)).toBe("gemini-4-hydrogen");

    const ph = normalizeModelInfo("MODEL_PLACEHOLDER_M18", catalog);
    expect(ph.isPlaceholder).toBe(true);
    expect(ph.canonicalId).toBe("MODEL_PLACEHOLDER_M18");
    expect(findModelPricing("MODEL_PLACEHOLDER_M18", catalog)).toEqual({
      input: 0,
      cachedInput: 0,
      output: 0,
      tier: "unknown",
    });

    const vertexClaude = normalizeModelInfo(
      "projects/p1/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5@20250929",
      catalog,
    );
    expect(vertexClaude.canonicalId).toBe("claude-sonnet-4-5");
    expect(vertexClaude.isPlaceholder).toBe(false);

    const tieredHydrogen = normalizeModelInfo("gemini-4-hydrogen-tiered-xhigh", catalog);
    expect(tieredHydrogen.canonicalId).toBe("gemini-4-hydrogen");
    expect(tieredHydrogen.thinkingTier).toBe("xhigh");

    expect(normalizeModelId("gemini-4-hydrogen-sonar", catalog)).toBe("gemini-4-hydrogen");
    expect(normalizeModelId("gemini-3-8-flash-preview-04-17", catalog)).toBe("gemini-3.8-flash");
    expect(normalizeModelId("gemini-omni-1-2-flash", catalog)).toBe("gemini-omni-1.2-flash");
    expect(normalizeModelId("claude-sonnet-4.5-thinking", catalog)).toBe("claude-sonnet-4-5");
    expect(normalizeModelId("agy-hydrogen-thinking", catalog)).toBe("gemini-4-hydrogen");
  });

  it("folds model variant suffixes and aliases into canonical rows in analyzeTokenWindow", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots", "models.json"), "utf8"),
    ) as ModelsSnapshot;

    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const records: UsageRecord[] = [
      makeRecord({ ts: "2026-12-01T11:00:00.000Z", model: "gemini-4-hydrogen-medium", input_tokens: 1000, output_tokens: 200 }),
      makeRecord({ ts: "2026-12-01T11:10:00.000Z", model: "gemini-4-hydrogen-tiered-high", input_tokens: 2000, output_tokens: 300 }),
      makeRecord({ ts: "2026-12-01T11:20:00.000Z", model: "gemini-4-hydrogen-sonar", input_tokens: 3000, output_tokens: 400 }),
      makeRecord({ ts: "2026-12-01T11:30:00.000Z", model: "agy-hydrogen", input_tokens: 4000, output_tokens: 500 }),
    ];

    const res = analyzeTokenWindow(records, {
      window: "5h",
      models: modelsSnap.models,
      nowMs,
    });

    expect(res.by_model).toHaveLength(1);
    expect(res.by_model[0]?.model).toBe("gemini-4-hydrogen");
    expect(res.by_model[0]?.requests).toBe(4);
    expect(res.by_model[0]?.input_tokens).toBe(10_000);
    expect(res.by_model[0]?.output_tokens).toBe(1_400);
  });

  it("isolates 0-token unknown lifecycle events from by_model while preserving audit counts", () => {
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const records: UsageRecord[] = [
      makeRecord({
        ts: "2026-12-01T11:00:00.000Z",
        session_hash: "sess-hook-only",
        model: "unknown",
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        error_code: "429",
      }),
      makeRecord({
        ts: "2026-12-01T11:10:00.000Z",
        session_hash: "sess-real",
        model: "gemini-4-hydrogen",
        input_tokens: 5000,
        output_tokens: 500,
      }),
    ];

    expect(isZeroTokenUnknownLifecycleEvent(records[0]!)).toBe(true);
    expect(isZeroTokenUnknownLifecycleEvent(records[1]!)).toBe(false);

    const res = analyzeTokenWindow(records, { window: "5h", nowMs });
    expect(res.record_count).toBe(2);
    expect(res.session_count).toBe(2);
    expect(res.error_count).toBe(1);
    expect(res.rate_limit_429_count).toBe(1);
    expect(res.by_model).toHaveLength(1);
    expect(res.by_model[0]?.model).toBe("gemini-4-hydrogen");
  });

  it("dynamically consumes server-driven normalization_rules without code changes", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots", "models.json"), "utf8"),
    ) as ModelsSnapshot;

    const customRules: NormalizationRules = {
      rules_version: 99,
      placeholder_prefixes: ["MODEL_PLACEHOLDER_", "INTERNAL_DUMMY_"],
      enum_mappings: {
        MODEL_NEW_INTERNAL_ENUM: "gemini-4-carbon",
      },
      suffix_strip_patterns: [
        { pattern: "-fasttrack-([a-z0-9]+)$", capture_thinking_tier_group: 1 },
        { pattern: "-canary$" },
        // Invalid/oversized pattern should be safely ignored without crashing
        { pattern: "[invalid-regex" },
      ],
      version_format_rules: [
        { pattern: "^(gemini-(?:omni-)?)(\\d+)-(\\d+)(?=-|$)", replace: "$1$2.$3" },
      ],
      fallback_pricing: {
        default: { input_per_1m_usd: 4.0, cached_ratio: 0.25, output_per_1m_usd: 16.0, tier: "medium" },
        rules: [
          { match_any: ["quantum"], input_per_1m_usd: 9.0, cached_ratio: 0.1, output_per_1m_usd: 45.0, tier: "very_high" },
        ],
      },
    };

    expect(
      normalizeModelInfo("INTERNAL_DUMMY_01", modelsSnap.models, customRules).isPlaceholder,
    ).toBe(true);
    expect(
      normalizeModelId("MODEL_NEW_INTERNAL_ENUM", modelsSnap.models, customRules),
    ).toBe("gemini-4-carbon");

    const info = normalizeModelInfo("gemini-4-hydrogen-fasttrack-xhigh-canary", modelsSnap.models, customRules);
    expect(info.canonicalId).toBe("gemini-4-hydrogen");
    expect(info.thinkingTier).toBe("xhigh");

    const pricing = findModelPricing("gemini-5-quantum-alpha", modelsSnap.models, customRules);
    expect(pricing).toEqual({
      input: 9.0,
      cachedInput: 0.9,
      output: 45.0,
      tier: "very_high",
    });
  });

  it("avoids false-positive long_session_snowball on healthy warm-cache low-input sessions and flags redundant_tool_calls", () => {
    // Healthy warm-cache session at 80K (<160K) with 35 turns should NOT trigger snowball
    const healthyWarmRecords: UsageRecord[] = Array.from({ length: 35 }, (_, i) =>
      makeRecord({
        ts: new Date(nowMs - (35 - i) * 30_000).toISOString(),
        model: "gemini-4-hydrogen",
        input_tokens: 4_000,
        cache_read_tokens: 76_000,
        output_tokens: 400,
        turn_index: i + 1,
        context_used_pct: 15,
      }),
    );

    const healthyReport = analyzeAntipatterns(healthyWarmRecords, {
      window: "24h",
      nowMs,
      transcriptMeta: {
        total_steps: 40,
        user_turns: 4,
        assistant_turns: 35,
        tool_call_count: 10,
        tool_error_count: 0,
        max_consecutive_tool_failures: 0,
        consecutive_failure_tool_type: null,
        has_compact_event: false,
        steps_since_last_compact: 40,
        loop_detected: false,
        redundant_read_file_count: 1,
        redundant_read_file_pct: 10,
        polling_dup_count: 0,
        polling_dup_rate_pct: 0,
        peak_input_tokens: 80_000,
        latest_input_tokens: 80_000,
      },
    });
    expect(healthyReport.recommendations.map((r) => r.category)).not.toContain(
      "long_session_snowball",
    );
    expect(healthyReport.recommendations.map((r) => r.category)).not.toContain(
      "redundant_tool_calls",
    );

    // Redundant read_file & polling calls should trigger redundant_tool_calls
    const redundantReport = analyzeAntipatterns(healthyWarmRecords, {
      window: "24h",
      nowMs,
      transcriptMeta: {
        total_steps: 40,
        user_turns: 4,
        assistant_turns: 35,
        tool_call_count: 25,
        tool_error_count: 0,
        max_consecutive_tool_failures: 0,
        consecutive_failure_tool_type: null,
        has_compact_event: false,
        steps_since_last_compact: 40,
        loop_detected: false,
        redundant_read_file_count: 6,
        redundant_read_file_pct: 40,
        polling_dup_count: 6,
        polling_dup_rate_pct: 24,
        peak_input_tokens: 80_000,
        latest_input_tokens: 80_000,
      },
    });
    const redRec = redundantReport.recommendations.find(
      (r) => r.category === "redundant_tool_calls",
    );
    expect(redRec).toBeDefined();
    expect(redRec?.severity).toBe("high");
    expect(redRec?.evidence).toContain("6 unedited file re-reads");
    expect(redRec?.evidence).toContain("6 exact-duplicate polling/tool calls");
  });

  it("flags polling_loop as high severity at >=100K context with USD estimate and Reactive Wakeup prescription", () => {
    const nowMs = Date.now();
    const records: UsageRecord[] = [
      {
        ts: new Date(nowMs - 60_000).toISOString(),
        provider: "antigravity",
        product: "agy",
        session_id: "sess-poll",
        model: "gemini-4-hydrogen",
        input_tokens: 10_000,
        cache_read_tokens: 125_000,
        output_tokens: 500,
        thinking_tokens: 0,
        tool_calls: 1,
        turn_index: 1,
        project_hash: null,
        auth_mode: "google_oauth",
      },
    ];

    const report = analyzeAntipatterns(records, {
      window: "24h",
      nowMs,
      transcriptMeta: {
        total_steps: 150,
        user_turns: 3,
        assistant_turns: 70,
        tool_call_count: 100,
        tool_error_count: 0,
        max_consecutive_tool_failures: 0,
        consecutive_failure_tool_type: null,
        has_compact_event: false,
        steps_since_last_compact: 150,
        loop_detected: false,
        polling_dup_count: 5,
        polling_dup_rate_pct: 5, // < 15% global ratio (would have been missed by 4b)
        polling_loop_detected: true,
        polling_sequence_count: 6,
        polling_streak_max: 6,
        polling_tools: ["manage_task"],
        polling_wasted_tokens: 827_000,
        polling_peak_context_tokens: 138_000,
        polling_waste_pct: 15.2,
      },
    });

    const pollRec = report.recommendations.find((r) => r.category === "polling_loop");
    expect(pollRec).toBeDefined();
    expect(pollRec?.severity).toBe("high");
    expect(pollRec?.polling_wasted_tokens).toBe(827_000);
    expect(pollRec?.estimated_wasted_usd).toBeGreaterThan(0);
    expect(pollRec?.evidence).toContain("827,000 tokens");
    expect(pollRec?.action).toContain("NotificationTimeoutSeconds");
    expect(pollRec?.action).toContain("PreToolUse");
  });

  it("splits by_session_kind with strict USD cost conservation and detects v0.3.0 subagent/sonar antipatterns", () => {
    const modelsSnap = JSON.parse(
      readFileSync(join(process.cwd(), "snapshots/models.json"), "utf8"),
    ) as ModelsSnapshot;
    const nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const ts = new Date(nowMs - 3600_000).toISOString();

    const records: UsageRecord[] = [
      {
        v: 1,
        ts,
        provider: "antigravity",
        product: "agy",
        session_hash: "parent-1",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 10_000,
        cache_read_tokens: 90_000,
        output_tokens: 1_000,
        context_used_pct: null,
        tool_calls: 1,
        turn_index: 1,
        error_code: null,
        project_hash: "proj12345678",
        auth_mode: "google_oauth",
        session_kind: "parent",
      },
      // 4 inherit subagents (with 1 bloated >=200K) + 1 misrouted flash subagent
      ...Array.from({ length: 4 }, (_, idx) => ({
        v: 1 as const,
        ts,
        provider: "antigravity" as const,
        product: "agy" as const,
        session_hash: `sub-inherit-${idx}`,
        model: "gemini-4-hydrogen-medium",
        input_tokens: 40_000,
        cache_read_tokens: idx === 0 ? 180_000 : 0,
        output_tokens: 20_000,
        context_used_pct: null,
        tool_calls: 2,
        turn_index: 1,
        error_code: null,
        project_hash: "proj12345678",
        auth_mode: "google_oauth",
        session_kind: "user_subagent" as const,
        parent_session_hash: "parent-1",
        subagent_type: idx === 0 ? "senior-cua-engineer" : "research",
        requested_model_tier: "inherit" as const,
      })),
      {
        v: 1,
        ts,
        provider: "antigravity",
        product: "agy",
        session_hash: "sub-flash-1",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 1_000,
        context_used_pct: null,
        tool_calls: 1,
        turn_index: 1,
        error_code: null,
        project_hash: "proj12345678",
        auth_mode: "google_oauth",
        session_kind: "user_subagent",
        parent_session_hash: "parent-1",
        subagent_type: "explorer",
        requested_model_tier: "flash",
      },
      // Sonar monitor (expensive, 0% cache) vs Flash-Lite monitor (cheap)
      {
        v: 1,
        ts,
        provider: "antigravity",
        product: "agy",
        session_hash: "cli-mon-sonar",
        model: "gemini-4-hydrogen-sonar",
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        output_tokens: 5_000,
        context_used_pct: null,
        tool_calls: 0,
        turn_index: 1,
        error_code: null,
        project_hash: null,
        auth_mode: "google_oauth",
        data_quality: "estimated_from_cli_log",
        session_kind: "agy_monitor",
      },
      {
        v: 1,
        ts,
        provider: "antigravity",
        product: "agy",
        session_hash: "cli-mon-lite",
        model: "gemini-3.5-flash-lite",
        input_tokens: 100_000,
        cache_read_tokens: 0,
        output_tokens: 2_000,
        context_used_pct: null,
        tool_calls: 0,
        turn_index: 1,
        error_code: null,
        project_hash: null,
        auth_mode: "google_oauth",
        data_quality: "estimated_from_cli_log",
        session_kind: "agy_monitor",
      },
      // Checkpoint
      {
        v: 1,
        ts,
        provider: "antigravity",
        product: "agy",
        session_hash: "parent-1",
        model: "gemini-4-hydrogen-medium",
        input_tokens: 500,
        cache_read_tokens: 49_500,
        output_tokens: 100,
        context_used_pct: null,
        tool_calls: 0,
        turn_index: 2,
        error_code: null,
        project_hash: "proj12345678",
        auth_mode: "google_oauth",
        session_kind: "agy_checkpoint",
      },
    ];

    const analysis = analyzeTokenWindow(records, {
      window: "24h",
      models: modelsSnap.models,
      normalizationRules: modelsSnap.normalization_rules,
      nowMs,
    });

    expect(analysis.by_session_kind).toHaveLength(5);
    const kindSumUsd = analysis.by_session_kind!.reduce(
      (s, k) => s + k.estimated_total_usd,
      0,
    );
    expect(Math.abs(kindSumUsd - analysis.thinking_cost_estimate.estimated_total_usd)).toBeLessThan(0.01);

    const kindSumTokens = analysis.by_session_kind!.reduce((s, k) => s + k.total_tokens, 0);
    expect(kindSumTokens).toBe(analysis.total_tokens);

    const sonarBucket = analysis.by_session_kind!.find(
      (k) => k.session_kind === "agy_monitor_sonar",
    )!;
    const liteBucket = analysis.by_session_kind!.find(
      (k) => k.session_kind === "agy_monitor_flash_lite",
    )!;
    expect(sonarBucket.record_count).toBe(1);
    expect(liteBucket.record_count).toBe(1);
    expect(sonarBucket.estimated_total_usd).toBeGreaterThan(liteBucket.estimated_total_usd);

    expect(analysis.subagent_summary).toBeDefined();
    expect(analysis.subagent_summary?.session_count).toBe(5);
    expect(analysis.subagent_summary?.bloated_subagent_count_200k).toBe(1);

    const report = analyzeAntipatterns(records, {
      window: "24h",
      models: modelsSnap.models,
      nowMs,
    });
    const cats = new Set(report.recommendations.map((r) => r.category));
    expect(cats.has("subagent_model_downgrade_opportunity")).toBe(true);
    expect(cats.has("subagent_model_routing_mismatch")).toBe(true);
    expect(cats.has("sonar_background_spend_spike")).toBe(true);
    expect(cats.has("subagent_context_bloat")).toBe(true);
  });
});
