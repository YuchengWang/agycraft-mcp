import type { UsageRecord } from "../collectors/agy-hook.js";
import {
  ChannelRegistry,
  loadBundledChannelRegistry,
  type CompiledAuthChannel,
} from "../collectors/channel-registry.js";
import type { TranscriptStructuralMeta } from "../collectors/transcript-meta.js";
import { formatBucketKey, normalizeTimezone } from "../storage/rollups.js";
import type {
  AuthContext,
  AuthMode,
  ChannelsSnapshot,
  ModelEntry,
} from "../types.js";
import { estimateTokenCosts } from "./token-window.js";
import { evaluateSessionLifecycle } from "./session-lifecycle.js";

import { getLocalizedBehavior, type SupportedLocale } from "../i18n.js";

export interface SavingRecommendation {
  id: string;
  severity: "high" | "medium" | "low";
  category:
    | "long_session_snowball"
    | "heavy_model_mismatch"
    | "thinking_downgrade"
    | "infinite_loop_warning"
    | "redundant_tool_calls"
    | "polling_loop"
    | "missing_geminiignore"
    | "low_kv_cache_efficiency"
    | "peak_window_misalignment"
    | "burst_rpm_tpm_throttling"
    | "background_spend_warning";
  title: string;
  evidence: string;
  action: string;
  estimated_savings_pct: string;
  estimated_wasted_usd?: number;
  polling_wasted_tokens?: number;
}

export interface BehaviorSummaryTopModel {
  model: string;
  requests: number;
  token_share_pct: number;
  total_tokens: number;
}

export interface BehaviorSummaryPeakHour {
  bucket: string;
  requests: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
}

export interface BehaviorSummary {
  avg_input_tokens_per_request: number;
  cache_hit_rate_pct: number;
  estimated_cache_savings_usd: number;
  light_model_request_share_pct: number;
  heavy_model_request_share_pct: number;
  top_models: BehaviorSummaryTopModel[];
  peak_hours: BehaviorSummaryPeakHour[];
  project_share_of_global_pct: number | null;
  auth_context: {
    active_auth_mode: AuthMode;
    has_mixed_auth: boolean;
  };
}

export interface SavingRecommendationsReport {
  window: "24h" | "7d";
  scope?: "global" | "project";
  project_hash?: string;
  auth_mode_filter?: string;
  analyzed_records: number;
  recommendations: SavingRecommendation[];
  healthy: boolean;
  note?: string;
  behavior_summary: BehaviorSummary;
  executive_summary: string;
  channel_reports?: Record<string, SavingRecommendationsReport>;
}

export interface HourlyDistributionBucket {
  bucket: string;
  total_tokens: number;
  rate_limit_429_count: number;
  requests?: number;
  cache_hit_rate_pct?: number;
}

const HEAVY_MODEL_RE = /(neon|carbon|pro|ultra|opus)/i;

export function analyzeAntipatterns(
  records: UsageRecord[],
  options?: {
    window?: "24h" | "7d";
    scope?: "global" | "project";
    projectHash?: string;
    transcriptMeta?: TranscriptStructuralMeta | null;
    hasGeminiIgnore?: boolean;
    hourlyBuckets?: HourlyDistributionBucket[];
    models?: ModelEntry[];
    timezone?: string;
    authContext?: Pick<AuthContext, "active_auth_mode" | "has_mixed_auth">;
    authMode?: AuthMode | "auto" | "all";
    channels?: ChannelsSnapshot | ChannelRegistry;
    nowMs?: number;
    locale?: SupportedLocale;
  },
): SavingRecommendationsReport {
  const window = options?.window ?? "24h";
  const scope = options?.scope ?? "global";
  const nowMs = options?.nowMs ?? Date.now();
  const locale = options?.locale ?? "en";
  const registry =
    options?.channels instanceof ChannelRegistry
      ? options.channels
      : options?.channels
        ? ChannelRegistry.fromSnapshot(options.channels)
        : loadBundledChannelRegistry();

  const requestedAuthMode = options?.authMode;
  const isSpecificAuthFilter = Boolean(
    requestedAuthMode &&
      requestedAuthMode !== "auto" &&
      requestedAuthMode !== "all" &&
      requestedAuthMode !== "unknown",
  );
  const resolvedFilterChannel = isSpecificAuthFilter && requestedAuthMode
    ? registry.resolveChannelId(requestedAuthMode)
    : undefined;

  const activeChannelForPolicy: CompiledAuthChannel | undefined = resolvedFilterChannel
    ? registry.getChannel(resolvedFilterChannel)
    : options?.authContext?.active_auth_mode &&
        options.authContext.active_auth_mode !== "unknown"
      ? registry.getChannel(options.authContext.active_auth_mode)
      : undefined;

  const cutoffMs = nowMs - (window === "24h" ? 86400_000 : 7 * 86400_000);
  const windowRecords = records.filter((r) => {
    const ts = Date.parse(r.ts);
    if (Number.isNaN(ts) || ts < cutoffMs) {
      return false;
    }
    if (resolvedFilterChannel) {
      return registry.matchesChannel(r.auth_mode, resolvedFilterChannel);
    }
    return true;
  });
  const filtered =
    scope === "project"
      ? windowRecords.filter(
          (r) => Boolean(options?.projectHash) && r.project_hash === options?.projectHash,
        )
      : windowRecords;

  const recs: SavingRecommendation[] = [];

  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  for (const r of filtered) {
    totalUncachedInput += r.input_tokens;
    totalCacheRead += r.cache_read_tokens ?? 0;
  }
  const totalInputWithCache = totalUncachedInput + totalCacheRead;
  const cacheHitRatePct =
    totalInputWithCache > 0 ? (totalCacheRead / totalInputWithCache) * 100 : 0;

  // 1. Long-session snowball detection (joint token watermark + KV cache + lifecycle state machine)
  const longSessions = new Map<
    string,
    {
      sessionHash: string;
      maxTurn: number;
      maxCtxPct: number | null;
      totalInput: number;
      totalCacheRead: number;
      peakReqInput: number;
      latestReqInput: number;
      latestTsMs: number;
      maxIdleGapSec: number;
      recent429Count: number;
      recentWindows: Array<{ input: number; cacheRead: number }>;
      turns: number;
    }
  >();
  for (const r of filtered) {
    const cur = longSessions.get(r.session_hash) ?? {
      sessionHash: r.session_hash,
      maxTurn: 0,
      maxCtxPct: null,
      totalInput: 0,
      totalCacheRead: 0,
      peakReqInput: 0,
      latestReqInput: 0,
      latestTsMs: 0,
      maxIdleGapSec: 0,
      recent429Count: 0,
      recentWindows: [],
      turns: 0,
    };
    cur.maxTurn = Math.max(cur.maxTurn, r.turn_index);
    if (typeof r.context_used_pct === "number") {
      cur.maxCtxPct =
        cur.maxCtxPct === null
          ? r.context_used_pct
          : Math.max(cur.maxCtxPct, r.context_used_pct);
    }
    const cacheRead = r.cache_read_tokens ?? 0;
    const reqInput = r.input_tokens + cacheRead;
    cur.totalInput += reqInput;
    cur.totalCacheRead += cacheRead;
    if (reqInput > cur.peakReqInput) {
      cur.peakReqInput = reqInput;
    }
    const tsMs = Date.parse(r.ts);
    if (!Number.isNaN(tsMs)) {
      if (cur.latestTsMs > 0 && tsMs > cur.latestTsMs) {
        const gapSec = (tsMs - cur.latestTsMs) / 1000;
        if (gapSec > cur.maxIdleGapSec) {
          cur.maxIdleGapSec = gapSec;
        }
      }
      if (tsMs >= cur.latestTsMs) {
        cur.latestTsMs = tsMs;
        cur.latestReqInput = reqInput;
      }
    } else {
      cur.latestReqInput = reqInput;
    }
    if (
      r.error_code &&
      (r.error_code.includes("429") || r.error_code.includes("RESOURCE_EXHAUSTED"))
    ) {
      cur.recent429Count += 1;
    }
    cur.recentWindows.push({ input: r.input_tokens, cacheRead });
    if (cur.recentWindows.length > 3) {
      cur.recentWindows.shift();
    }
    cur.turns += 1;
    longSessions.set(r.session_hash, cur);
  }

  const snowballSessions = [...longSessions.values()].filter((s) => {
    const recentInputSum = s.recentWindows.reduce(
      (sum, w) => sum + w.input + w.cacheRead,
      0,
    );
    const recentCacheSum = s.recentWindows.reduce((sum, w) => sum + w.cacheRead, 0);
    const recentHitPct =
      recentInputSum > 0 ? (recentCacheSum / recentInputSum) * 100 : 0;
    const sessionHitPct =
      s.totalInput > 0 ? (s.totalCacheRead / s.totalInput) * 100 : 0;

    const { decision } = evaluateSessionLifecycle(
      {
        session_hash: s.sessionHash,
        is_interactive: true,
        planner_turns_since_compact: Math.max(s.maxTurn, s.turns),
        current_input_tokens: Math.max(s.latestReqInput, s.peakReqInput),
        recent_cache_hit_pct: recentHitPct,
        idle_gap_sec: s.maxIdleGapSec,
        recent_429_count: s.recent429Count,
        recent_overflow_count: 0,
        model_context_limit: 512_000,
      },
      undefined,
      { nowMs, locale },
    );

    const highCtxUtilization = s.maxCtxPct !== null && s.maxCtxPct >= 70;
    const lifecycleFlagged = decision.action !== "HOLD_CACHE";
    const lowCacheMultiTurn =
      s.totalInput > 0 &&
      sessionHitPct < 85 &&
      (s.maxTurn >= 20 || s.turns >= 25);

    return highCtxUtilization || lifecycleFlagged || lowCacheMultiTurn;
  });

  const transcriptPeakInput = Math.max(
    options?.transcriptMeta?.peak_input_tokens ?? 0,
    options?.transcriptMeta?.latest_input_tokens ?? 0,
  );
  const allFilteredHealthySmallWarm =
    filtered.length > 0 &&
    snowballSessions.length === 0 &&
    cacheHitRatePct >= 85 &&
    [...longSessions.values()].every((s) => s.peakReqInput < 160_000);
  const transcriptUncompacted =
    Boolean(
      options?.transcriptMeta &&
        options.transcriptMeta.steps_since_last_compact >= 30 &&
        !allFilteredHealthySmallWarm &&
        (transcriptPeakInput >= 160_000 ||
          (transcriptPeakInput === 0 &&
            (snowballSessions.length > 0 || filtered.length === 0))),
    );

  if (snowballSessions.length > 0 || transcriptUncompacted) {
    const ctxValues = snowballSessions
      .map((s) => s.maxCtxPct)
      .filter((v): v is number => v !== null);
    const peakCtx = ctxValues.length > 0 ? Math.max(...ctxValues) : null;
    const peakTurn = Math.max(0, ...snowballSessions.map((s) => s.maxTurn));
    const snowballTotalInput = snowballSessions.reduce((s, v) => s + v.totalInput, 0);
    const snowballTotalTurns = snowballSessions.reduce((s, v) => s + v.turns, 0);
    const snowballAvgInput =
      snowballTotalTurns > 0 ? Math.round(snowballTotalInput / snowballTotalTurns) : 0;
    const avgInputLabel =
      snowballAvgInput >= 1000
        ? `~${Math.round(snowballAvgInput / 1000)}K`
        : `${snowballAvgInput}`;
    const highCacheHit = totalInputWithCache > 0 && cacheHitRatePct >= 85;
    const roundedHit = Math.round(cacheHitRatePct * 10) / 10;

    recs.push({
      id: "long_session_snowball",
      severity: "high",
      category: "long_session_snowball",
      title: "Long-session context snowball detected",
      evidence:
        snowballSessions.length > 0
          ? peakCtx !== null
            ? `${snowballSessions.length} session(s) reached turn ${peakTurn} / ${peakCtx}% context utilization without compacting.`
            : `${snowballSessions.length} session(s) reached turn ${peakTurn} (context % unavailable, avg ${avgInputLabel} input tokens/req) without compacting.`
          : `Transcript has ${options?.transcriptMeta?.steps_since_last_compact} steps since last /compact.`,
      action: highCacheHit
        ? `With ${roundedHit}% KV cache hit rate, avoid mechanical \`/compact\` every 12–15 turns (which breaks prefix caching); run \`/compact\` or start a fresh thread at phase milestones or when per-request input approaches 150K–200K tokens.`
        : "Run `/compact` (or `/compress`) every 12–15 turns or start a fresh thread per subtask. Uncompacted histories re-bill growing prefixes every turn.",
      estimated_savings_pct: highCacheHit ? "15–30%" : "35–60%",
    });
  }

  // 2. Heavy model mismatch (using Neon/Pro/Carbon for tiny low-complexity turns)
  const heavyTurns = filtered.filter((r) => HEAVY_MODEL_RE.test(r.model));
  const lightweightOnHeavy = heavyTurns.filter(
    (r) => r.output_tokens > 0 && r.output_tokens < 350 && r.tool_calls <= 1,
  );
  if (heavyTurns.length >= 4 && lightweightOnHeavy.length / heavyTurns.length >= 0.45) {
    const pct = Math.round((lightweightOnHeavy.length / heavyTurns.length) * 100);
    recs.push({
      id: "heavy_model_mismatch",
      severity: "high",
      category: "heavy_model_mismatch",
      title: "Heavy flagship model used for lightweight turns",
      evidence: `${lightweightOnHeavy.length}/${heavyTurns.length} (${pct}%) heavy-model turns produced <350 output tokens with <=1 tool call.`,
      action:
        "Adopt an Orchestrator workflow: use Gemini 4 Neon for architecture/planning, then route routine edits, tests, and greps to Gemini 4 Hydrogen or Gemini 3.8 Flash.",
      estimated_savings_pct: "50–75%",
    });
  }

  // 3. Thinking downgrade opportunity (high output ratio on heavy models)
  const totalHeavyInput = heavyTurns.reduce((s, r) => s + r.input_tokens, 0);
  const totalHeavyOutput = heavyTurns.reduce((s, r) => s + r.output_tokens, 0);
  if (
    heavyTurns.length >= 3 &&
    totalHeavyOutput > 15_000 &&
    (totalHeavyInput === 0 || totalHeavyOutput / Math.max(1, totalHeavyInput) >= 0.15)
  ) {
    const policy = activeChannelForPolicy?.definition.quota_reset_policy;
    const behaviors = activeChannelForPolicy?.definition.recommended_behaviors;
    const multiplierNote = policy?.thinking_bucket_multiplier
      ? `billed at ${policy.thinking_bucket_multiplier} input rate in ${policy.window_type} buckets`
      : policy
        ? `billed under ${activeChannelForPolicy?.definition.billing_model} (${policy.window_type})`
        : "billed at 4x–8x input rate in shared 5h/7d buckets";
    recs.push({
      id: "thinking_downgrade",
      severity: "medium",
      category: "thinking_downgrade",
      title: "High Thinking/output token burn on flagship models",
      evidence: `${totalHeavyOutput.toLocaleString()} output/thinking tokens on heavy models (${multiplierNote}).`,
      action:
        getLocalizedBehavior(behaviors, "thinking_guidance", locale) ??
        "Lower Thinking level (e.g. Medium/Low) for boilerplate coding & log parsing, reserving High Thinking strictly for multi-file debugging or architecture.",
      estimated_savings_pct: "25–45%",
    });
  }

  // 4. Agent infinite loop warning (from pure structural transcript metadata)
  if (options?.transcriptMeta?.loop_detected) {
    const tool = options.transcriptMeta.consecutive_failure_tool_type ?? "tool";
    const streak = options.transcriptMeta.max_consecutive_tool_failures;
    recs.push({
      id: "infinite_loop_warning",
      severity: "high",
      category: "infinite_loop_warning",
      title: `Autonomous failure loop detected (${streak} consecutive "${tool}" errors)`,
      evidence: `Transcript recorded ${streak} consecutive failures on "${tool}" (${options.transcriptMeta.tool_error_count} total tool errors).`,
      action:
        "Stop the agent immediately, inspect the failing command manually, fix the root cause or environment, and resume with a concise summary.",
      estimated_savings_pct: "40–80% on runaway turns",
    });
  }

  // 4b. Redundant / polling tool calls (non-error context bloat)
  if (options?.transcriptMeta) {
    const redundantReads = options.transcriptMeta.redundant_read_file_count ?? 0;
    const redundantReadPct = options.transcriptMeta.redundant_read_file_pct ?? 0;
    const pollingDups = options.transcriptMeta.polling_dup_count ?? 0;
    const pollingDupPct = options.transcriptMeta.polling_dup_rate_pct ?? 0;
    const hasRedundantReads = redundantReadPct >= 20 && redundantReads >= 5;
    const hasPollingDups = pollingDupPct >= 15 && pollingDups >= 5;

    if (hasRedundantReads || hasPollingDups) {
      const parts: string[] = [];
      if (hasRedundantReads) {
        parts.push(
          `${redundantReads} unedited file re-reads (${redundantReadPct}% of read_file calls)`,
        );
      }
      if (hasPollingDups) {
        parts.push(
          `${pollingDups} exact-duplicate polling/tool calls (${pollingDupPct}% of all tool calls)`,
        );
      }
      recs.push({
        id: "redundant_tool_calls",
        severity:
          redundantReadPct >= 35 || pollingDupPct >= 30 ? "high" : "medium",
        category: "redundant_tool_calls",
        title: "Redundant / polling tool calls inflating session context",
        evidence: `Transcript recorded ${parts.join(" and ")}.`,
        action:
          "Use `quick_outline` + targeted line ranges instead of re-reading unchanged files, and avoid polling `manage_task` / `call_mcp_tool` / `read_board` with identical arguments in loops.",
        estimated_savings_pct: "15–35%",
      });
    }

    // 4c. Dedicated polling_loop detector (consecutive/windowed sequence, immune to 15% global dilution)
    const pollingLoopDetected = options.transcriptMeta.polling_loop_detected === true;
    const pollingSeqCount = options.transcriptMeta.polling_sequence_count ?? 0;
    const pollingStreakMax = options.transcriptMeta.polling_streak_max ?? 0;
    const pollingWastedTokens = options.transcriptMeta.polling_wasted_tokens ?? 0;
    const pollingWastePct = options.transcriptMeta.polling_waste_pct ?? 0;
    const pollingPeakContext = options.transcriptMeta.polling_peak_context_tokens ?? 0;
    const pollingTools = options.transcriptMeta.polling_tools ?? [];

    if (pollingLoopDetected && pollingSeqCount >= 2) {
      const modelCounts = new Map<string, number>();
      for (const r of filtered) {
        modelCounts.set(r.model, (modelCounts.get(r.model) ?? 0) + 1);
      }
      let dominantModelName = "unknown";
      let maxModelCount = 0;
      for (const [m, c] of modelCounts.entries()) {
        if (c > maxModelCount) {
          maxModelCount = c;
          dominantModelName = m;
        }
      }
      const { totalUsd: pollingWastedUsd } = estimateTokenCosts(
        {
          model: dominantModelName,
          uncachedInputTokens: Math.round(
            pollingWastedTokens * (1 - cacheHitRatePct / 100),
          ),
          cacheReadTokens: Math.round(pollingWastedTokens * (cacheHitRatePct / 100)),
          outputTokens: 0,
        },
        options?.models ?? [],
      );
      const roundedWastedUsd = Math.round(pollingWastedUsd * 10000) / 10000;
      const isHighDepth = pollingPeakContext >= 100_000;
      const contextLabel =
        pollingPeakContext > 0
          ? `${Math.round(pollingPeakContext / 1000)}K+`
          : "high";

      recs.push({
        id: "polling_loop",
        severity: isHighDepth ? "high" : "medium",
        category: "polling_loop",
        title: `Polling loop detected (${pollingStreakMax} consecutive, ${pollingSeqCount} polling turns${isHighDepth ? ` at ${contextLabel} context` : ""})`,
        evidence: `Transcript recorded ${pollingSeqCount} polling turns (max streak: ${pollingStreakMax}; tools: ${pollingTools.join(", ") || "manage_task"}) at up to ${pollingPeakContext.toLocaleString()} input context tokens, wasting ~${pollingWastedTokens.toLocaleString()} tokens (${pollingWastePct}% of session tokens, ~$${roundedWastedUsd.toFixed(4)} USD).`,
        action:
          "Stop polling `manage_task(Action=\"status\"|\"list\")`. Pass `NotificationTimeoutSeconds` to `run_command` and immediately end your turn to wait for reactive background completion notifications (Reactive Wakeup); for >=60s tasks, run in background from the coordinator and pair with `agy-fast` `PreToolUse` soft-blocking.",
        estimated_savings_pct:
          pollingWastePct >= 1 ? `${Math.round(pollingWastePct)}%` : "10–25%",
        estimated_wasted_usd: roundedWastedUsd,
        polling_wasted_tokens: pollingWastedTokens,
      });
    }
  }

  // 5. Missing .geminiignore context hygiene check (when workspace_dir is inspected)
  if (options?.hasGeminiIgnore === false) {
    recs.push({
      id: "missing_geminiignore",
      severity: "medium",
      category: "missing_geminiignore",
      title: "Missing .geminiignore in workspace",
      evidence: "No .geminiignore file was found in the provided workspace_dir.",
      action:
        "Create a `.geminiignore` file (excluding `node_modules/`, `dist/`, `.venv/`, `__pycache__/`, `data/`, `logs/`, `tmp/`, `*.parquet`, `*.lock`) or run `npx agycraft-mcp doctor` for a recommended template.",
      estimated_savings_pct: "15–35%",
    });
  }

  // 6. Low KV cache efficiency (high uncached input ratio on multi-turn/long contexts)
  const hasLongTurns =
    snowballSessions.length > 0 ||
    [...longSessions.values()].some((s) => s.turns >= 5);

  if (
    filtered.length >= 4 &&
    totalInputWithCache >= 16_384 &&
    cacheHitRatePct < 30 &&
    (totalCacheRead > 0 || hasLongTurns)
  ) {
    const policy = activeChannelForPolicy?.definition.quota_reset_policy;
    const behaviors = activeChannelForPolicy?.definition.recommended_behaviors;
    const discountNote =
      policy?.supports_kv_cache_discount && policy.kv_cache_discount_rate
        ? ` (${policy.kv_cache_discount_rate} KV cache discount applies)`
        : "";
    recs.push({
      id: "low_kv_cache_efficiency",
      severity: "medium",
      category: "low_kv_cache_efficiency",
      title: `Low KV cache hit efficiency${discountNote}`,
      evidence: `KV cache hit rate is ${Math.round(cacheHitRatePct * 10) / 10}% (${totalCacheRead.toLocaleString()} cached / ${totalInputWithCache.toLocaleString()} total input tokens).`,
      action:
        getLocalizedBehavior(behaviors, "kv_cache_guidance", locale) ??
        "Keep system instructions, tool schemas, and file prefixes stable across turns to maximize implicit KV cache hits instead of re-paying full uncached input rates.",
      estimated_savings_pct: "20–50% on input cost",
    });
  }

  // 7. Peak window misalignment (burst concentration in 2-3 hours accompanied by 429s)
  const tz = normalizeTimezone(options?.timezone);
  const hourlyMap = new Map<
    string,
    {
      tokens: number;
      count429: number;
      requests: number;
      uncachedInput: number;
      cacheRead: number;
      cacheHitRatePct?: number;
    }
  >();
  if (options?.hourlyBuckets && options.hourlyBuckets.length > 0) {
    for (const b of options.hourlyBuckets) {
      hourlyMap.set(b.bucket, {
        tokens: b.total_tokens,
        count429: b.rate_limit_429_count,
        requests: b.requests ?? 0,
        uncachedInput: 0,
        cacheRead: 0,
        cacheHitRatePct: b.cache_hit_rate_pct,
      });
    }
  } else {
    for (const r of filtered) {
      const tsMs = Date.parse(r.ts);
      if (Number.isNaN(tsMs)) continue;
      const hourKey = formatBucketKey(tsMs, "hourly", tz);
      const cur = hourlyMap.get(hourKey) ?? {
        tokens: 0,
        count429: 0,
        requests: 0,
        uncachedInput: 0,
        cacheRead: 0,
      };
      const cacheRead = r.cache_read_tokens ?? 0;
      cur.requests += 1;
      cur.uncachedInput += r.input_tokens;
      cur.cacheRead += cacheRead;
      cur.tokens += r.input_tokens + cacheRead + r.output_tokens;
      if (
        r.error_code &&
        (r.error_code.includes("429") || r.error_code.includes("RESOURCE_EXHAUSTED"))
      ) {
        cur.count429 += 1;
      }
      hourlyMap.set(hourKey, cur);
    }
  }

  const hourlyValues = [...hourlyMap.values()];
  const totalHourlyTokens = hourlyValues.reduce((s, v) => s + v.tokens, 0);
  const total429 = hourlyValues.reduce((s, v) => s + v.count429, 0);
  if (hourlyValues.length >= 3 && totalHourlyTokens > 0 && total429 > 0) {
    const sortedTokens = hourlyValues.map((v) => v.tokens).sort((a, b) => b - a);
    const top3Tokens = sortedTokens.slice(0, 3).reduce((s, t) => s + t, 0);
    const top3SharePct = Math.round((top3Tokens / totalHourlyTokens) * 1000) / 10;
    if (top3SharePct >= 70) {
      const policy = activeChannelForPolicy?.definition.quota_reset_policy;
      const behaviors = activeChannelForPolicy?.definition.recommended_behaviors;
      const isRollingBucket = !policy || policy.window_type === "rolling_5h_7d";
      if (isRollingBucket) {
        recs.push({
          id: "peak_window_misalignment",
          severity: "medium",
          category: "peak_window_misalignment",
          title: "Peak window concentration causing 429 rate limits",
          evidence: `${top3SharePct}% of token volume was concentrated into 3 peak hours, triggering ${total429} 429/RESOURCE_EXHAUSTED error(s).`,
          action:
            getLocalizedBehavior(behaviors, "throttling_guidance", locale) ??
            "Stagger heavy batch runs across 5h rolling windows and align daily quota resets with PT midnight (America/Los_Angeles 00:00) to avoid burst exhaustion.",
          estimated_savings_pct: "15–30% fewer 429 retries",
        });
      } else {
        recs.push({
          id: "burst_rpm_tpm_throttling",
          severity: "medium",
          category: "burst_rpm_tpm_throttling",
          title: `Burst RPM/TPM concentration causing 429 throttling (${activeChannelForPolicy.definition.display_name})`,
          evidence: `${top3SharePct}% of token volume was concentrated into 3 peak hours, triggering ${total429} 429/RESOURCE_EXHAUSTED error(s) under ${policy.window_type}.`,
          action:
            getLocalizedBehavior(behaviors, "throttling_guidance", locale) ??
            "Spread concurrent requests across regions or upgrade RPM/TPM quota.",
          estimated_savings_pct: "15–30% fewer 429 retries",
        });
      }
    }
  }

  // 8. Background call spend warning (policy-driven: only when background_call_billed === true)
  if (activeChannelForPolicy?.definition.quota_reset_policy.background_call_billed) {
    const bgRecords = filtered.filter((r) => r.data_quality === "estimated_from_cli_log");
    const bgTokens = bgRecords.reduce((s, r) => s + r.input_tokens + r.output_tokens, 0);
    if (bgRecords.length >= 3 || bgTokens >= 10_000) {
      const channelName =
        locale === "zh"
          ? activeChannelForPolicy.definition.display_name_zh ??
            activeChannelForPolicy.definition.display_name
          : activeChannelForPolicy.definition.display_name;
      const defaultAction =
        locale === "zh"
          ? "检测到的后台轻量调用主要来自 agy 内置 Sonar 嵌入式监控（externalMonitorConfigManager）与会话 CHECKPOINT（配合 gemini-3.5-flash-lite / MODEL_TIER_FLASH_LITE）等 CLI 内部机制，并非外部恶意进程或独立死循环脚本；仅在 gcp_vertex_adc 按量通道且长驻空转时产生额外费用，建议空闲期退出长驻会话或隔离认证通道。"
          : "Detected background monitor/checkpoint calls originate primarily from built-in agy Sonar embedded monitoring (externalMonitorConfigManager) and session CHECKPOINT mechanisms (gemini-3.5-flash-lite / MODEL_TIER_FLASH_LITE), not external malicious processes or independent infinite-loop scripts. Extra cost only accrues when idling long-lived sessions on PAYG channels (e.g. gcp_vertex_adc); exit idle sessions or isolate auth channels.";
      recs.push({
        id: "background_spend_warning",
        severity: "medium",
        category: "background_spend_warning",
        title:
          locale === "zh"
            ? `${channelName} 上的 CLI 内置 Sonar / CHECKPOINT 后台调用计费提醒`
            : `Built-in CLI Sonar / CHECKPOINT background calls billed on ${channelName}`,
        evidence:
          locale === "zh"
            ? `检测到 ${bgRecords.length} 次估算后台 CLI 调用（共 ${bgTokens.toLocaleString()} tokens），主要来自 agy 内置 Sonar 嵌入式监控（externalMonitorConfigManager）与会话 CHECKPOINT（配合 gemini-3.5-flash-lite / MODEL_TIER_FLASH_LITE）等 CLI 内部机制，并非外部恶意进程或独立死循环脚本；仅在 gcp_vertex_adc 等按量通道且长驻空转时才产生额外费用。`
            : `Detected ${bgRecords.length} estimated background CLI call(s) (${bgTokens.toLocaleString()} tokens) on a pay-as-you-go/metered channel. These calls originate primarily from built-in agy Sonar embedded monitoring (externalMonitorConfigManager) and session CHECKPOINT mechanisms (gemini-3.5-flash-lite / MODEL_TIER_FLASH_LITE), not external malicious processes or independent infinite-loop scripts; extra cost only occurs when idling long-lived sessions on PAYG channels such as gcp_vertex_adc.`,
        action:
          getLocalizedBehavior(
            activeChannelForPolicy.definition.recommended_behaviors,
            "background_spend_guidance",
            locale,
          ) ?? defaultAction,
        estimated_savings_pct: "10–25% background spend",
      });
    }
  }

  const hasTelemetry = filtered.some(
    (r) =>
      r.input_tokens > 0 ||
      (r.cache_read_tokens ?? 0) > 0 ||
      r.output_tokens > 0 ||
      r.turn_index > 0 ||
      (r.context_used_pct !== null && r.context_used_pct > 0),
  );
  const note =
    filtered.length > 0 && !hasTelemetry && !options?.transcriptMeta
      ? "Local hook events lack token, turn, and context telemetry. Antipattern recommendations require token/turn telemetry (e.g. Gemini CLI OTel) or a local transcript_path."
      : undefined;

  // Behavior summary (100% numeric/enum/bucketed metadata)
  const catalog = options?.models ?? [];
  const totalOutput = filtered.reduce((s, r) => s + r.output_tokens, 0);
  const totalTokens = totalInputWithCache + totalOutput;
  const totalRequests = filtered.length;
  const avgInputTokensPerRequest =
    totalRequests > 0 ? Math.round(totalInputWithCache / totalRequests) : 0;
  const roundedCacheHitRatePct =
    totalInputWithCache > 0 ? Math.round(cacheHitRatePct * 10) / 10 : 0;

  const modelAgg = new Map<
    string,
    { requests: number; uncachedInput: number; cacheRead: number; output: number }
  >();
  for (const r of filtered) {
    const cur = modelAgg.get(r.model) ?? {
      requests: 0,
      uncachedInput: 0,
      cacheRead: 0,
      output: 0,
    };
    cur.requests += 1;
    cur.uncachedInput += r.input_tokens;
    cur.cacheRead += r.cache_read_tokens ?? 0;
    cur.output += r.output_tokens;
    modelAgg.set(r.model, cur);
  }

  let estimatedCacheSavingsUsd = 0;
  let lightModelRequests = 0;
  let heavyModelRequests = 0;
  const modelEntries: Array<{
    model: string;
    requests: number;
    total_tokens: number;
  }> = [];

  for (const [model, agg] of modelAgg.entries()) {
    const { pricing, cacheSavingsUsd } = estimateTokenCosts(
      {
        model,
        uncachedInputTokens: agg.uncachedInput,
        cacheReadTokens: agg.cacheRead,
        outputTokens: agg.output,
      },
      catalog,
    );
    estimatedCacheSavingsUsd += cacheSavingsUsd;
    if (pricing.tier === "low" || pricing.tier === "minimal") {
      lightModelRequests += agg.requests;
    } else if (
      pricing.tier === "high" ||
      pricing.tier === "very-high" ||
      pricing.tier === "very_high"
    ) {
      heavyModelRequests += agg.requests;
    }
    const modelTotalTokens = agg.uncachedInput + agg.cacheRead + agg.output;
    modelEntries.push({
      model,
      requests: agg.requests,
      total_tokens: modelTotalTokens,
    });
  }

  modelEntries.sort(
    (a, b) => b.total_tokens - a.total_tokens || b.requests - a.requests,
  );
  const topModels: BehaviorSummaryTopModel[] = modelEntries
    .slice(0, 3)
    .map((m) => ({
      model: m.model,
      requests: m.requests,
      token_share_pct:
        totalTokens > 0
          ? Math.round((m.total_tokens / totalTokens) * 1000) / 10
          : totalRequests > 0
            ? Math.round((m.requests / totalRequests) * 1000) / 10
            : 0,
      total_tokens: m.total_tokens,
    }));

  const lightModelRequestSharePct =
    totalRequests > 0
      ? Math.round((lightModelRequests / totalRequests) * 1000) / 10
      : 0;
  const heavyModelRequestSharePct =
    totalRequests > 0
      ? Math.round((heavyModelRequests / totalRequests) * 1000) / 10
      : 0;

  const hasBucketRequests = Boolean(
    options?.hourlyBuckets?.some((b) => typeof b.requests === "number"),
  );
  const peakHoursSource =
    options?.hourlyBuckets && options.hourlyBuckets.length > 0 && hasBucketRequests
      ? options.hourlyBuckets.map((b) => ({
          bucket: b.bucket,
          requests: b.requests ?? 0,
          total_tokens: b.total_tokens,
          cache_hit_rate_pct: b.cache_hit_rate_pct ?? 0,
        }))
      : [...hourlyMap.entries()].map(([bucket, v]) => {
          const inputTotal = v.uncachedInput + v.cacheRead;
          const hitPct =
            typeof v.cacheHitRatePct === "number"
              ? v.cacheHitRatePct
              : inputTotal > 0
                ? Math.round((v.cacheRead / inputTotal) * 1000) / 10
                : 0;
          return {
            bucket,
            requests: v.requests,
            total_tokens: v.tokens,
            cache_hit_rate_pct: hitPct,
          };
        });

  const peakHours: BehaviorSummaryPeakHour[] = peakHoursSource
    .filter((b) => b.requests > 0 || b.total_tokens > 0)
    .sort((a, b) => b.total_tokens - a.total_tokens || b.requests - a.requests)
    .slice(0, 3);

  const globalTotalTokens = windowRecords.reduce(
    (s, r) => s + r.input_tokens + (r.cache_read_tokens ?? 0) + r.output_tokens,
    0,
  );
  const projectShareOfGlobalPct =
    scope === "project"
      ? globalTotalTokens > 0
        ? Math.round((totalTokens / globalTotalTokens) * 1000) / 10
        : 0
      : null;

  const roundedSavingsUsd = Math.round(estimatedCacheSavingsUsd * 10000) / 10000;
  const effectiveAuthMode: AuthMode = resolvedFilterChannel
    ? registry.toLegacyAuthMode(resolvedFilterChannel)
    : (options?.authContext?.active_auth_mode ?? "unknown");
  const authSummary = {
    active_auth_mode: effectiveAuthMode,
    has_mixed_auth: options?.authContext?.has_mixed_auth ?? false,
  };

  const behaviorSummary: BehaviorSummary = {
    avg_input_tokens_per_request: avgInputTokensPerRequest,
    cache_hit_rate_pct: roundedCacheHitRatePct,
    estimated_cache_savings_usd: roundedSavingsUsd,
    light_model_request_share_pct: lightModelRequestSharePct,
    heavy_model_request_share_pct: heavyModelRequestSharePct,
    top_models: topModels,
    peak_hours: peakHours,
    project_share_of_global_pct: projectShareOfGlobalPct,
    auth_context: authSummary,
  };

  const isShadowBucket =
    activeChannelForPolicy?.definition.quota_reset_policy.window_type === "rolling_5h_7d" ||
    authSummary.active_auth_mode === "google_oauth";

  const executiveSummary = buildExecutiveSummary({
    window,
    scope,
    requests: totalRequests,
    totalTokens,
    avgInputTokensPerRequest,
    cacheHitRatePct: roundedCacheHitRatePct,
    estimatedCacheSavingsUsd: roundedSavingsUsd,
    projectShareOfGlobalPct,
    isShadowBucket,
    recommendations: recs,
    hasMissingTelemetryNote: Boolean(note),
  });

  // Multi-channel split reports when authMode is "all" or "auto" with >=2 distinct channels
  let channelReports: Record<string, SavingRecommendationsReport> | undefined;
  if (!isSpecificAuthFilter && (!requestedAuthMode || requestedAuthMode === "auto" || requestedAuthMode === "all")) {
    const distinctChannelIds = new Set<string>();
    for (const r of filtered) {
      if (r.auth_mode && r.auth_mode !== "unknown") {
        distinctChannelIds.add(registry.resolveChannelId(r.auth_mode));
      }
    }
    if (distinctChannelIds.size >= 2 || (requestedAuthMode === "all" && distinctChannelIds.size >= 1)) {
      channelReports = {};
      for (const chId of distinctChannelIds) {
        channelReports[chId] = analyzeAntipatterns(records, {
          ...options,
          authMode: chId,
          channels: registry,
          hourlyBuckets: undefined,
        });
      }
    }
  }

  return {
    window,
    ...(options?.scope ? { scope } : {}),
    ...(scope === "project" && options?.projectHash
      ? { project_hash: options.projectHash }
      : {}),
    ...(requestedAuthMode ? { auth_mode_filter: requestedAuthMode } : {}),
    analyzed_records: filtered.length,
    recommendations: recs,
    healthy: recs.length === 0,
    ...(note ? { note } : {}),
    behavior_summary: behaviorSummary,
    executive_summary: executiveSummary,
    ...(channelReports ? { channel_reports: channelReports } : {}),
  };
}

function buildExecutiveSummary(params: {
  window: "24h" | "7d";
  scope: "global" | "project";
  requests: number;
  totalTokens: number;
  avgInputTokensPerRequest: number;
  cacheHitRatePct: number;
  estimatedCacheSavingsUsd: number;
  projectShareOfGlobalPct: number | null;
  isShadowBucket: boolean;
  recommendations: SavingRecommendation[];
  hasMissingTelemetryNote: boolean;
}): string {
  const {
    window,
    scope,
    requests,
    totalTokens,
    avgInputTokensPerRequest,
    cacheHitRatePct,
    estimatedCacheSavingsUsd,
    projectShareOfGlobalPct,
    isShadowBucket,
    recommendations,
    hasMissingTelemetryNote,
  } = params;

  if (requests === 0) {
    return `No usage records found in the ${window} ${scope} window; run active sessions or enable Gemini CLI OTel to capture token telemetry.`;
  }

  const shareText =
    scope === "project" && projectShareOfGlobalPct !== null
      ? ` (${projectShareOfGlobalPct}% of global volume)`
      : "";
  const costLabel = isShadowBucket
    ? `$${estimatedCacheSavingsUsd.toFixed(2)} API-equivalent shadow cost saved`
    : `$${estimatedCacheSavingsUsd.toFixed(2)} saved`;
  const usagePart = `${window} ${scope} summary: ${requests.toLocaleString()} requests totaling ${totalTokens.toLocaleString()} tokens${shareText}, averaging ${avgInputTokensPerRequest.toLocaleString()} input tokens/req with ${cacheHitRatePct}% KV cache hit rate (${costLabel}).`;

  if (recommendations.length === 0) {
    if (hasMissingTelemetryNote) {
      return `${usagePart} Token telemetry is incomplete; enable Gemini CLI OTel or pass transcript_path for deeper antipattern diagnostics.`;
    }
    return `${usagePart} Status: healthy with no quota-burning antipatterns detected; maintain stable prefixes and current model tier routing.`;
  }

  const rank: Record<SavingRecommendation["severity"], number> = {
    high: 0,
    medium: 1,
    low: 2,
  };
  const sorted = [...recommendations].sort(
    (a, b) => rank[a.severity] - rank[b.severity],
  );
  const top = sorted[0]!;
  return `${usagePart} Primary bottleneck: ${top.title} (${recommendations.length} issue(s) flagged). Top action: ${top.action}`;
}
