import type { SupportedLocale } from "../i18n.js";

export type LifecycleAction =
  | "HOLD_CACHE"
  | "SUGGEST_COMPACT"
  | "SUGGEST_NEW_SESSION"
  | "URGENT_ROTATE";

export type LifecycleReasonCode =
  | "BELOW_THRESHOLD"
  | "WARM_CACHE_HOLD"
  | "LATENCY_INFLECTION_COMPACT"
  | "CACHE_EXPIRED_NEW_SESSION"
  | "HIGH_WATERMARK_NEW_SESSION"
  | "CRITICAL_CEILING_OR_ERROR";

export interface SessionLifecycleMetrics {
  session_hash: string;
  is_interactive: boolean;
  planner_turns_since_compact: number;
  current_input_tokens: number;
  recent_cache_hit_pct: number;
  idle_gap_sec: number;
  recent_429_count: number;
  recent_overflow_count: number;
  model_context_limit: number;
  has_recent_compact?: boolean;
  previous_input_tokens?: number;
  model?: string;
  latest_output_tokens?: number;
  estimated_image_bytes?: number;
}

export interface SessionLifecycleDecision {
  action: LifecycleAction;
  reason_code: LifecycleReasonCode;
  should_notify: boolean;
  message?: string;
  cooldown_until_turn?: number;
  subagent_anomaly?: boolean;
  reset_applied?: boolean;
}

export interface AlertCooldownState {
  last_action: LifecycleAction;
  last_notified_turn: number;
  last_notified_ms: number;
  last_notified_tokens: number;
  last_observed_tokens?: number;
}

export interface EvaluateLifecycleOptions {
  nowMs?: number;
  locale?: SupportedLocale;
}

const ACTION_RANK: Record<LifecycleAction, number> = {
  HOLD_CACHE: 0,
  SUGGEST_COMPACT: 1,
  SUGGEST_NEW_SESSION: 2,
  URGENT_ROTATE: 3,
};

const COOLDOWN_TURNS: Record<Exclude<LifecycleAction, "HOLD_CACHE">, number> = {
  SUGGEST_COMPACT: 15,
  SUGGEST_NEW_SESSION: 10,
  URGENT_ROTATE: 3,
};
const HIGH_COMPACT_COOLDOWN_TURNS = 8;

function formatTokensK(tokens: number): string {
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return `${tokens}`;
}

export function formatLifecycleTelemetryTag(m: SessionLifecycleMetrics): string {
  const ctx = formatTokensK(Math.max(0, m.current_input_tokens));
  const hit = Math.round(Math.max(0, Math.min(100, m.recent_cache_hit_pct)) * 10) / 10;
  const idleSec = Math.round(Math.max(0, m.idle_gap_sec));
  const warmth =
    idleSec >= 300 || hit < 50 ? "COLD" : hit >= 85 ? "WARM" : "COOLING";
  return `[ctx: ${ctx} | cache: ${hit}% ${warmth} | idle: ${idleSec}s | turns: ${m.planner_turns_since_compact}]`;
}

export function formatLifecycleAdvice(
  action: LifecycleAction,
  reason: LifecycleReasonCode,
  m: SessionLifecycleMetrics,
  locale: SupportedLocale = "zh",
): string | undefined {
  if (action === "HOLD_CACHE") {
    return undefined;
  }

  const cLabel = formatTokensK(m.current_input_tokens);
  const hitLabel = `${Math.round(m.recent_cache_hit_pct * 10) / 10}%`;
  const uploadKb = Math.round((m.current_input_tokens * 4.5) / 1024);

  if (locale === "zh") {
    switch (action) {
      case "SUGGEST_COMPACT":
        return m.current_input_tokens >= 180_000
          ? `[agycraft] 当前上下文已达 ${cLabel} (单次上行 ~${uploadKb} KB/req，KV 命中 ${hitLabel})，处于 180K–240K 高水位区间；请在当前阶段收口后立即 /compact 或总结交接后新开会话。`
          : `[agycraft] 当前上下文已达 ${cLabel} (单次上行 ~${uploadKb} KB/req，KV 命中 ${hitLabel})，已跨过 150K 延迟拐点；建议在当前阶段收尾后运行 /compact（避免中断热缓存）。`;
      case "SUGGEST_NEW_SESSION":
        return reason === "CACHE_EXPIRED_NEW_SESSION"
          ? `[agycraft] 上下文 ${cLabel} (~${uploadKb} KB/req) 且 KV 缓存已冷 (空闲 ${Math.round(m.idle_gap_sec)}s / 命中 ${hitLabel})；建议总结当前结论后新开会话，避免冷启动全额计费。`
          : `[agycraft] 上下文已达 ${cLabel} (~${uploadKb} KB/req，≥240K 高水位)；建议总结交接摘要后新开会话，比继续续聊或压缩更省 Token。`;
      case "URGENT_ROTATE":
        return `[agycraft] 高优告警：上下文 ${cLabel} (~${uploadKb} KB/req) 已触及硬上限或限流/溢出风险 (${m.recent_429_count}x 429, ${m.recent_overflow_count}x overflow)，请立即 /compact 或导出状态新开会话止损。`;
    }
  }

  switch (action) {
    case "SUGGEST_COMPACT":
      return m.current_input_tokens >= 180_000
        ? `[agycraft] Context reached ${cLabel} (~${uploadKb} KB/req upload, KV hit ${hitLabel}), in the 180K-240K high-watermark zone; run /compact immediately after wrapping up this phase or hand off to a new session.`
        : `[agycraft] Context reached ${cLabel} (~${uploadKb} KB/req upload, KV hit ${hitLabel}), past the 150K latency inflection; run /compact at the next phase milestone to preserve warm cache.`;
    case "SUGGEST_NEW_SESSION":
      return reason === "CACHE_EXPIRED_NEW_SESSION"
        ? `[agycraft] Context is ${cLabel} (~${uploadKb} KB/req) with cold KV cache (idle ${Math.round(m.idle_gap_sec)}s / hit ${hitLabel}); start a new session with a short summary to avoid cold-start re-billing.`
        : `[agycraft] Context reached ${cLabel} (~${uploadKb} KB/req, >=240K high watermark); start a new session with a brief handoff summary instead of snowballing.`;
    case "URGENT_ROTATE":
      return `[agycraft] URGENT: Context ${cLabel} (~${uploadKb} KB/req) hit critical ceiling or 429/overflow risk (${m.recent_429_count}x 429, ${m.recent_overflow_count}x overflow); /compact or rotate to a new session immediately.`;
  }
}

export function formatCompactAdoptedCelebration(
  tokensBefore: number,
  tokensAfter: number,
  tokensDropped: number,
  locale: SupportedLocale = "zh",
): string {
  const beforeLabel = formatTokensK(tokensBefore);
  const afterLabel = formatTokensK(tokensAfter);
  const dropPct =
    tokensBefore > 0 ? Math.round((tokensDropped / tokensBefore) * 100) : 0;
  const savedKbPerReq = Math.round((tokensDropped * 4.5) / 1024);
  if (locale === "zh") {
    return `[agycraft] /compact 止损生效：上下文 ${beforeLabel} → ${afterLabel} (-${dropPct}%)，单轮上行流量直降 ~${savedKbPerReq} KB/req。`;
  }
  return `[agycraft] /compact impact: context ${beforeLabel} -> ${afterLabel} (-${dropPct}%), upload payload reduced by ~${savedKbPerReq} KB/req.`;
}

export function evaluateSessionLifecycle(
  m: SessionLifecycleMetrics,
  prevState?: AlertCooldownState,
  nowMsOrOptions: number | EvaluateLifecycleOptions = Date.now(),
): { decision: SessionLifecycleDecision; nextState: AlertCooldownState } {
  const nowMs =
    typeof nowMsOrOptions === "number"
      ? nowMsOrOptions
      : (nowMsOrOptions.nowMs ?? Date.now());
  const locale: SupportedLocale =
    typeof nowMsOrOptions === "number"
      ? "zh"
      : (nowMsOrOptions.locale ?? "zh");

  const c = Math.max(0, m.current_input_tokens);
  const h = Math.max(0, Math.min(100, m.recent_cache_hit_pct));
  const idle = Math.max(0, m.idle_gap_sec);
  const ceilingRatio = m.model_context_limit > 0 ? c / m.model_context_limit : 0;

  // Detect compaction or >=40% context drop -> reset state machine & cooldowns
  const prevTokens =
    m.previous_input_tokens ??
    prevState?.last_observed_tokens ??
    prevState?.last_notified_tokens ??
    0;
  const dropped40Pct = prevTokens > 0 && (prevTokens - c) / prevTokens >= 0.4;
  const resetApplied = Boolean(m.has_recent_compact || dropped40Pct);
  const effectivePrevState = resetApplied ? undefined : prevState;

  let action: LifecycleAction = "HOLD_CACHE";
  let reason: LifecycleReasonCode = "BELOW_THRESHOLD";

  // 1. Highest priority: critical ceiling (>=360K or >=70% window), overflow, or large-context 429
  if (
    c >= 360_000 ||
    ceilingRatio >= 0.7 ||
    m.recent_overflow_count > 0 ||
    (m.recent_429_count > 0 && c >= 140_000)
  ) {
    action = "URGENT_ROTATE";
    reason = "CRITICAL_CEILING_OR_ERROR";
  }
  // 2. High watermark (>=240K) or cold cache (>=100K with >=300s idle or <50% hit) -> new session
  else if (c >= 240_000) {
    action = "SUGGEST_NEW_SESSION";
    reason = "HIGH_WATERMARK_NEW_SESSION";
  } else if (c >= 100_000 && (idle >= 300 || h < 50)) {
    action = "SUGGEST_NEW_SESSION";
    reason = "CACHE_EXPIRED_NEW_SESSION";
  }
  // 3. Latency inflection (150K-240K) with warm cache (>=85%, idle < 300s) & >=25 planner turns -> /compact
  else if (c >= 150_000 && h >= 85 && idle < 300 && m.planner_turns_since_compact >= 25) {
    action = "SUGGEST_COMPACT";
    reason = "LATENCY_INFLECTION_COMPACT";
  }
  // 4. Hysteresis: stay in SUGGEST_COMPACT between 120K and 150K until dropping below 120K
  else if (
    effectivePrevState?.last_action === "SUGGEST_COMPACT" &&
    c >= 120_000 &&
    c < 150_000
  ) {
    action = "SUGGEST_COMPACT";
    reason = "LATENCY_INFLECTION_COMPACT";
  } else if (c >= 120_000 && h >= 90 && idle < 300) {
    action = "HOLD_CACHE";
    reason = "WARM_CACHE_HOLD";
  }

  // Subagent budget guard: surface >=150K token warnings and escalate >=200K
  // non-interactive subagents to URGENT_ROTATE with subagent_anomaly flag.
  const subagentAnomaly = !m.is_interactive && c >= 200_000;
  if (!m.is_interactive) {
    if (c >= 200_000) {
      action = "URGENT_ROTATE";
      reason = "CRITICAL_CEILING_OR_ERROR";
    } else if (c >= 150_000 && action === "HOLD_CACHE") {
      action = "SUGGEST_COMPACT";
      reason = "LATENCY_INFLECTION_COMPACT";
    }
  }

  // Cooldown & deduplication
  const turnGap =
    m.planner_turns_since_compact -
    (effectivePrevState?.last_notified_turn ?? -999);
  const secGap = (nowMs - (effectivePrevState?.last_notified_ms ?? 0)) / 1000;
  const upgraded = effectivePrevState
    ? ACTION_RANK[action] > ACTION_RANK[effectivePrevState.last_action]
    : action !== "HOLD_CACHE";

  const compactCooldownTurns =
    c >= 180_000 ? HIGH_COMPACT_COOLDOWN_TURNS : COOLDOWN_TURNS.SUGGEST_COMPACT;

  let shouldNotify = false;
  if (action !== "HOLD_CACHE") {
    if (upgraded) {
      shouldNotify = true;
    } else if (action === "URGENT_ROTATE" && turnGap >= COOLDOWN_TURNS.URGENT_ROTATE) {
      shouldNotify = true;
    } else if (
      action === "SUGGEST_NEW_SESSION" &&
      turnGap >= COOLDOWN_TURNS.SUGGEST_NEW_SESSION &&
      secGap >= 300
    ) {
      shouldNotify = true;
    } else if (
      action === "SUGGEST_COMPACT" &&
      turnGap >= compactCooldownTurns &&
      secGap >= (c >= 180_000 ? 300 : 600)
    ) {
      shouldNotify = true;
    }
  }

  const nextState: AlertCooldownState = shouldNotify
    ? {
        last_action: action,
        last_notified_turn: m.planner_turns_since_compact,
        last_notified_ms: nowMs,
        last_notified_tokens: c,
        last_observed_tokens: c,
      }
    : {
        last_action: action,
        last_notified_turn: effectivePrevState?.last_notified_turn ?? 0,
        last_notified_ms: effectivePrevState?.last_notified_ms ?? 0,
        last_notified_tokens: effectivePrevState?.last_notified_tokens ?? 0,
        last_observed_tokens: c,
      };

  const effectiveCooldown =
    action === "SUGGEST_COMPACT"
      ? compactCooldownTurns
      : action !== "HOLD_CACHE"
        ? COOLDOWN_TURNS[action]
        : 0;
  const cooldownUntilTurn =
    action !== "HOLD_CACHE"
      ? (shouldNotify
          ? m.planner_turns_since_compact
          : (effectivePrevState?.last_notified_turn ?? m.planner_turns_since_compact)) +
        effectiveCooldown
      : undefined;

  return {
    decision: {
      action,
      reason_code: reason,
      should_notify: shouldNotify,
      ...(shouldNotify
        ? { message: formatLifecycleAdvice(action, reason, m, locale) }
        : {}),
      ...(cooldownUntilTurn !== undefined
        ? { cooldown_until_turn: cooldownUntilTurn }
        : {}),
      ...(subagentAnomaly ? { subagent_anomaly: true } : {}),
      ...(resetApplied ? { reset_applied: true } : {}),
    },
    nextState,
  };
}
