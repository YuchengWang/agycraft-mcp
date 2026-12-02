import type { UsageRecord } from "../collectors/agy-hook.js";
import type { AuthMode, ModelEntry } from "../types.js";

export type UsageWindow = "5h" | "24h" | "7d" | "30d" | "all";

export interface ModelUsageBreakdown {
  model: string;
  requests: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  estimated_input_usd: number;
  estimated_cache_savings_usd: number;
  estimated_output_and_thinking_usd: number;
  estimated_total_usd: number;
  shared_bucket_cost_tier: string;
}

export interface TokenWindowAnalysis {
  window: UsageWindow;
  product_filter: string;
  scope: "global" | "project";
  project_hash?: string;
  auth_mode_filter: AuthMode | "all";
  unattributed_sessions_excluded?: number;
  unattributed_sessions_note?: string;
  data_mode:
    | "exact_token_logs"
    | "transcript_token_logs"
    | "hook_events_without_tokens"
    | "transcript_timestamps_only";
  usage_note?: string;
  record_count: number;
  session_count: number;
  total_uncached_input_tokens: number;
  total_cache_read_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  error_count: number;
  rate_limit_429_count: number;
  peak_context_used_pct: number | null;
  oldest_event_ms: number | null;
  below_kv_cache_threshold_requests: number;
  shared_bucket_risk: "low" | "moderate" | "high" | "critical";
  thinking_cost_estimate: {
    estimated_input_usd: number;
    estimated_cache_savings_usd: number;
    estimated_output_and_thinking_usd: number;
    estimated_total_usd: number;
    output_cost_share_pct: number;
    note: string;
  };
  by_model: ModelUsageBreakdown[];
}

export const WINDOW_MS: Record<Exclude<UsageWindow, "all">, number> = {
  "5h": 5 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

const DEFAULT_PRICING = {
  input_per_1m_usd: 1.25,
  output_per_1m_usd: 10.0,
};

export function findModelEntry(
  modelId: string,
  catalog: ModelEntry[],
): ModelEntry | undefined {
  const lower = modelId.toLowerCase();
  const exact = catalog.find(
    (m) =>
      m.id.toLowerCase() === lower ||
      m.api_model_id.toLowerCase() === lower ||
      m.display_name.toLowerCase() === lower ||
      (m.codename && m.codename.toLowerCase() === lower),
  );
  return (
    exact ??
    catalog.find(
      (m) =>
        lower.includes(m.id.toLowerCase()) ||
        m.id.toLowerCase().includes(lower) ||
        lower.includes(m.api_model_id.toLowerCase()) ||
        (m.codename && lower.includes(m.codename.toLowerCase())),
    )
  );
}

export function findModelPricing(
  modelId: string,
  catalog: ModelEntry[],
): { input: number; cachedInput: number; output: number; tier: string } {
  const partial = findModelEntry(modelId, catalog);

  if (partial?.pricing) {
    const input = partial.pricing.input_per_1m_usd;
    const cachedInput =
      typeof partial.pricing.cached_input_per_1m_usd === "number"
        ? partial.pricing.cached_input_per_1m_usd
        : input * 0.25;
    return {
      input,
      cachedInput,
      output: partial.pricing.output_per_1m_usd,
      tier: partial.quota_profile?.shared_bucket_cost_tier ?? "medium",
    };
  }
  const lower = modelId.toLowerCase();
  if (lower.includes("flash-lite") || lower.includes("lite")) {
    return { input: 0.1, cachedInput: 0.025, output: 0.4, tier: "low" };
  }
  if (lower.includes("flash") || lower.includes("hydrogen")) {
    return { input: 0.3, cachedInput: 0.075, output: 2.5, tier: "low" };
  }
  if (lower.includes("neon") || lower.includes("pro") || lower.includes("carbon")) {
    return { input: 2.0, cachedInput: 0.5, output: 12.0, tier: "high" };
  }
  return {
    input: DEFAULT_PRICING.input_per_1m_usd,
    cachedInput: DEFAULT_PRICING.input_per_1m_usd * 0.25,
    output: DEFAULT_PRICING.output_per_1m_usd,
    tier: "medium",
  };
}

export function estimateTokenCosts(
  params: {
    model: string;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
  },
  catalog: ModelEntry[],
): {
  pricing: { input: number; cachedInput: number; output: number; tier: string };
  inputUsd: number;
  cacheSavingsUsd: number;
  outputUsd: number;
  totalUsd: number;
} {
  const pricing = findModelPricing(params.model, catalog);
  const inputUsd =
    (params.uncachedInputTokens / 1_000_000) * pricing.input +
    (params.cacheReadTokens / 1_000_000) * pricing.cachedInput;
  const cacheSavingsUsd = Math.max(
    0,
    (params.cacheReadTokens / 1_000_000) * (pricing.input - pricing.cachedInput),
  );
  const outputUsd = (params.outputTokens / 1_000_000) * pricing.output;
  return {
    pricing,
    inputUsd,
    cacheSavingsUsd,
    outputUsd,
    totalUsd: inputUsd + outputUsd,
  };
}

export function analyzeTokenWindow(
  records: UsageRecord[],
  options: {
    window: UsageWindow;
    product?: string;
    models?: ModelEntry[];
    nowMs?: number;
    scope?: "global" | "project";
    projectHash?: string;
    authMode?: AuthMode | "all";
    activeAuthMode?: AuthMode;
    dataModeOverride?: TokenWindowAnalysis["data_mode"];
    unattributedSessionCount?: number;
  },
): TokenWindowAnalysis {
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs =
    options.window === "all"
      ? Number.NEGATIVE_INFINITY
      : nowMs - WINDOW_MS[options.window];
  const catalog = options.models ?? [];
  const scope = options.scope ?? "global";
  const authModeFilter = options.authMode ?? "all";

  const baseFiltered = records.filter((r) => {
    const ts = Date.parse(r.ts);
    if (Number.isNaN(ts) || ts < cutoffMs) {
      return false;
    }
    if (
      options.product &&
      options.product !== "all" &&
      r.product !== options.product
    ) {
      return false;
    }
    if (authModeFilter !== "all" && (r.auth_mode ?? "unknown") !== authModeFilter) {
      return false;
    }
    return true;
  });

  const unattributedSessionsInWindow = new Set<string>();
  for (const r of baseFiltered) {
    if (!r.project_hash) {
      const key =
        typeof r.session_hash === "string" && r.session_hash.trim().length > 0
          ? r.session_hash.trim()
          : "default-session";
      unattributedSessionsInWindow.add(key);
    }
  }

  const filtered =
    scope === "project"
      ? baseFiltered.filter(
          (r) => Boolean(options.projectHash) && r.project_hash === options.projectHash,
        )
      : baseFiltered;

  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let errorCount = 0;
  let rateLimit429Count = 0;
  let peakCtxPct: number | null = null;
  let oldestMs: number | null = null;
  let belowKvCacheThresholdRequests = 0;

  const sessions = new Set<string>();
  const modelMap = new Map<
    string,
    {
      requests: number;
      uncachedInput: number;
      cacheRead: number;
      output: number;
    }
  >();

  for (const r of filtered) {
    const uncached = r.input_tokens;
    const cacheRead = r.cache_read_tokens ?? 0;
    const reqTotalInput = uncached + cacheRead;

    totalUncachedInput += uncached;
    totalCacheRead += cacheRead;
    totalOutput += r.output_tokens;
    const sessionKey =
      typeof r.session_hash === "string" && r.session_hash.trim().length > 0
        ? r.session_hash.trim()
        : "default-session";
    sessions.add(sessionKey);

    const matchedEntry = findModelEntry(r.model, catalog);
    const kvMinTokens = matchedEntry?.specs?.implicit_cache_min_tokens ?? 4096;
    if (
      kvMinTokens > 0 &&
      reqTotalInput > 0 &&
      reqTotalInput < kvMinTokens &&
      cacheRead === 0
    ) {
      belowKvCacheThresholdRequests += 1;
    }

    const ts = Date.parse(r.ts);
    if (!Number.isNaN(ts) && (oldestMs === null || ts < oldestMs)) {
      oldestMs = ts;
    }

    if (r.error_code) {
      errorCount += 1;
      if (r.error_code.includes("429") || r.error_code.includes("RESOURCE_EXHAUSTED")) {
        rateLimit429Count += 1;
      }
    }

    if (r.context_used_pct !== null) {
      peakCtxPct =
        peakCtxPct === null
          ? r.context_used_pct
          : Math.max(peakCtxPct, r.context_used_pct);
    }

    const agg = modelMap.get(r.model) ?? {
      requests: 0,
      uncachedInput: 0,
      cacheRead: 0,
      output: 0,
    };
    agg.requests += 1;
    agg.uncachedInput += uncached;
    agg.cacheRead += cacheRead;
    agg.output += r.output_tokens;
    modelMap.set(r.model, agg);
  }

  let totalInputUsd = 0;
  let totalCacheSavingsUsd = 0;
  let totalOutputUsd = 0;
  const byModel: ModelUsageBreakdown[] = [];

  for (const [model, agg] of modelMap.entries()) {
    const {
      pricing,
      inputUsd: inUsd,
      cacheSavingsUsd,
      outputUsd: outUsd,
    } = estimateTokenCosts(
      {
        model,
        uncachedInputTokens: agg.uncachedInput,
        cacheReadTokens: agg.cacheRead,
        outputTokens: agg.output,
      },
      catalog,
    );
    totalInputUsd += inUsd;
    totalCacheSavingsUsd += cacheSavingsUsd;
    totalOutputUsd += outUsd;

    const modelInputTotal = agg.uncachedInput + agg.cacheRead;
    const modelCacheHitRate =
      modelInputTotal > 0
        ? Math.round((agg.cacheRead / modelInputTotal) * 1000) / 10
        : 0;

    byModel.push({
      model,
      requests: agg.requests,
      uncached_input_tokens: agg.uncachedInput,
      cache_read_tokens: agg.cacheRead,
      input_tokens: modelInputTotal,
      output_tokens: agg.output,
      total_tokens: modelInputTotal + agg.output,
      cache_hit_rate_pct: modelCacheHitRate,
      estimated_input_usd: round4(inUsd),
      estimated_cache_savings_usd: round4(cacheSavingsUsd),
      estimated_output_and_thinking_usd: round4(outUsd),
      estimated_total_usd: round4(inUsd + outUsd),
      shared_bucket_cost_tier: pricing.tier,
    });
  }

  byModel.sort((a, b) => b.total_tokens - a.total_tokens);

  const totalInput = totalUncachedInput + totalCacheRead;
  const totalTokens = totalInput + totalOutput;
  const cacheHitRatePct =
    totalInput > 0 ? Math.round((totalCacheRead / totalInput) * 1000) / 10 : 0;
  const dataMode = resolveDataMode(
    filtered.length,
    totalTokens,
    options.dataModeOverride,
  );
  const usageNote =
    dataMode === "hook_events_without_tokens"
      ? `Local hook events (${filtered.length} record(s)) were recorded without token or model fields. Refer to the official AGY/CLI quota UI for authoritative remaining %, or enable Gemini CLI OTel for exact local token counts.`
      : undefined;
  const excludedUnattributed = unattributedSessionsInWindow.size;
  const totalUsd = totalInputUsd + totalOutputUsd;
  const outputCostSharePct =
    totalUsd > 0 ? Math.round((totalOutputUsd / totalUsd) * 1000) / 10 : 0;

  const risk = assessSharedBucketRisk(
    options.window,
    totalTokens,
    rateLimit429Count,
    byModel,
  );

  return {
    window: options.window,
    product_filter: options.product ?? "all",
    scope,
    ...(scope === "project" && options.projectHash
      ? { project_hash: options.projectHash }
      : {}),
    auth_mode_filter: authModeFilter,
    ...(scope === "project"
      ? {
          unattributed_sessions_excluded: excludedUnattributed,
          unattributed_sessions_note:
            excludedUnattributed > 0
              ? `${excludedUnattributed} unattributed/derived session(s) without workspace mapping in history.jsonl were excluded from project scope.`
              : "All attributed sessions for this project are included; any unattributed subagent sessions are excluded in project scope.",
        }
      : {}),
    data_mode: dataMode,
    ...(usageNote ? { usage_note: usageNote } : {}),
    record_count: filtered.length,
    session_count: sessions.size,
    total_uncached_input_tokens: totalUncachedInput,
    total_cache_read_tokens: totalCacheRead,
    total_input_tokens: totalInput,
    total_output_tokens: totalOutput,
    total_tokens: totalTokens,
    cache_hit_rate_pct: cacheHitRatePct,
    error_count: errorCount,
    rate_limit_429_count: rateLimit429Count,
    peak_context_used_pct: peakCtxPct,
    oldest_event_ms: oldestMs,
    below_kv_cache_threshold_requests: belowKvCacheThresholdRequests,
    shared_bucket_risk: risk,
    thinking_cost_estimate: {
      estimated_input_usd: round4(totalInputUsd),
      estimated_cache_savings_usd: round4(totalCacheSavingsUsd),
      estimated_output_and_thinking_usd: round4(totalOutputUsd),
      estimated_total_usd: round4(totalUsd),
      output_cost_share_pct: outputCostSharePct,
      note:
        options.activeAuthMode === "google_oauth" || authModeFilter === "google_oauth"
          ? "API-equivalent shadow cost (measures shared 5h/7d subscription quota pressure, not direct cash billing). Thinking tokens are weighted at output rates (typically 4x–8x input cost); high output cost share signals a Thinking-budget or model-tier optimization opportunity."
          : "Estimated at API list rates (API-equivalent shadow cost under subscription plans). Thinking tokens are billed at output rates (typically 4x–8x input cost). High output cost share signals a Thinking-budget or model-tier optimization opportunity.",
    },
    by_model: byModel,
  };
}

export function resolveDataMode(
  recordCount: number,
  totalTokens: number,
  override?: TokenWindowAnalysis["data_mode"],
): TokenWindowAnalysis["data_mode"] {
  if (recordCount === 0) {
    return "transcript_timestamps_only";
  }
  if (totalTokens > 0 && override === "transcript_token_logs") {
    return "transcript_token_logs";
  }
  return totalTokens > 0 ? "exact_token_logs" : "hook_events_without_tokens";
}

function assessSharedBucketRisk(
  window: UsageWindow,
  totalTokens: number,
  rateLimit429Count: number,
  byModel: ModelUsageBreakdown[],
): "low" | "moderate" | "high" | "critical" {
  if (rateLimit429Count >= 3) {
    return "critical";
  }
  const heavyTokens = byModel
    .filter(
      (m) =>
        m.shared_bucket_cost_tier === "high" ||
        m.shared_bucket_cost_tier === "very_high",
    )
    .reduce((sum, m) => sum + m.total_tokens, 0);

  const scale =
    window === "5h"
      ? 1
      : window === "24h"
        ? 3
        : window === "7d"
          ? 10
          : window === "30d"
            ? 35
            : 60;
  if (totalTokens > 8_000_000 * scale || heavyTokens > 4_000_000 * scale) {
    return "critical";
  }
  if (totalTokens > 3_000_000 * scale || heavyTokens > 1_500_000 * scale || rateLimit429Count > 0) {
    return "high";
  }
  if (totalTokens > 1_000_000 * scale) {
    return "moderate";
  }
  return "low";
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
