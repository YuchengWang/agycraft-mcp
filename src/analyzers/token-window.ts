import type { UsageRecord } from "../collectors/agy-hook.js";
import type {
  AuthMode,
  FallbackPricingConfig,
  ModelEntry,
  NormalizationRules,
} from "../types.js";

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

export type SessionKindBreakdownKey =
  | "parent"
  | "user_subagent"
  | "agy_monitor_sonar"
  | "agy_monitor_flash_lite"
  | "agy_checkpoint";

export interface SessionKindBreakdown {
  session_kind: SessionKindBreakdownKey;
  session_count: number;
  record_count: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  estimated_total_usd: number;
  cost_share_pct: number;
  cold_start_requests: number;
}

export interface SubagentTypeSummary {
  subagent_type: string;
  session_count: number;
  record_count: number;
  total_tokens: number;
  estimated_total_usd: number;
}

export interface SubagentSummary {
  session_count: number;
  record_count: number;
  inherit_share_pct: number;
  bloated_subagent_count_150k: number;
  bloated_subagent_count_200k: number;
  top_subagent_types: SubagentTypeSummary[];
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
  by_session_kind?: SessionKindBreakdown[];
  subagent_summary?: SubagentSummary;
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

const GENERIC_CODENAMES = new Set([
  "flash",
  "flash-lite",
  "live",
  "pro",
  "lite",
  "mini",
  "nano",
  "ultra",
  "2.5 pro",
  "2.5 flash",
  "2.0 flash",
  "2.0 flash-lite",
  "1.5 pro",
  "1.5 flash",
]);

export interface NormalizedModelInfo {
  canonicalId: string;
  thinkingTier?: string;
  isPlaceholder: boolean;
}

const MAX_RULE_PATTERN_LENGTH = 256;

const DEFAULT_FALLBACK_PRICING: FallbackPricingConfig = {
  default: {
    input_per_1m_usd: DEFAULT_PRICING.input_per_1m_usd,
    cached_ratio: 0.25,
    output_per_1m_usd: DEFAULT_PRICING.output_per_1m_usd,
    tier: "medium",
  },
  rules: [
    { match_any: ["opus"], input_per_1m_usd: 15.0, cached_ratio: 0.1, output_per_1m_usd: 75.0, tier: "high" },
    { match_any: ["haiku"], input_per_1m_usd: 0.8, cached_ratio: 0.1, output_per_1m_usd: 4.0, tier: "low" },
    { match_any: ["claude", "sonnet"], input_per_1m_usd: 3.0, cached_ratio: 0.1, output_per_1m_usd: 15.0, tier: "medium" },
    { match_any: ["flash-lite", "lite"], input_per_1m_usd: 0.1, cached_ratio: 0.25, output_per_1m_usd: 0.4, tier: "low" },
    { match_any: ["flash", "hydrogen"], input_per_1m_usd: 0.3, cached_ratio: 0.25, output_per_1m_usd: 2.5, tier: "low" },
    { match_any: ["neon", "carbon"], input_per_1m_usd: 2.0, cached_ratio: 0.25, output_per_1m_usd: 12.0, tier: "high" },
    { match_any: ["pro"], input_per_1m_usd: 1.25, cached_ratio: 0.25, output_per_1m_usd: 10.0, tier: "high" },
  ],
};

const DEFAULT_NORMALIZATION_RULES: NormalizationRules = {
  rules_version: 1,
  placeholder_prefixes: ["MODEL_PLACEHOLDER_"],
  enum_mappings: {
    MODEL_TIER_FLASH_LITE: "gemini-3.5-flash-lite",
    SIR_FLASH_LITE: "gemini-3.5-flash-lite",
    MODEL_TIER_FLASH: "gemini-3.8-flash",
  },
  prefix_strip_patterns: [
    "^(?:projects/[^/]+/locations/[^/]+/(?:publishers/[^/]+/)?models/|publishers/[^/]+/models/|models/)",
  ],
  suffix_strip_patterns: [
    { pattern: "-tiered-([a-z0-9-]+)$", capture_thinking_tier_group: 1 },
    { pattern: "-(low|medium|high|xhigh)$", capture_thinking_tier_group: 1 },
    { pattern: "(?:@|-)\\d{8}$" },
    { pattern: "-preview(?:-\\d{2}-\\d{2})?$" },
    { pattern: "-sonar$" },
  ],
  version_format_rules: [
    { pattern: "^(gemini-(?:omni-)?)(\\d+)-(\\d+)(?=-|$)", replace: "$1$2.$3" },
    { pattern: "^(claude-(?:[a-z]+-)?)(\\d+)\\.(\\d+)(?=-|$)", replace: "$1$2-$3" },
  ],
  fallback_pricing: DEFAULT_FALLBACK_PRICING,
};

interface CompiledSuffixRule {
  regex: RegExp;
  captureTierGroup?: number;
}

interface CompiledVersionRule {
  regex: RegExp;
  replace: string;
}

export interface CompiledNormalizationRules {
  placeholderPrefixes: string[];
  enumMappings: Map<string, string>;
  prefixStripPatterns: RegExp[];
  suffixStripPatterns: CompiledSuffixRule[];
  versionFormatRules: CompiledVersionRule[];
  fallbackPricing: FallbackPricingConfig;
}

const compiledRulesCache = new WeakMap<NormalizationRules, CompiledNormalizationRules>();
let defaultCompiledRules: CompiledNormalizationRules | null = null;

function safeCompileRegExp(pattern: string, flags = "i"): RegExp | null {
  if (
    typeof pattern !== "string" ||
    pattern.length === 0 ||
    pattern.length > MAX_RULE_PATTERN_LENGTH
  ) {
    return null;
  }
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function compileNormalizationRules(
  rules?: NormalizationRules,
): CompiledNormalizationRules {
  if (!rules) {
    if (!defaultCompiledRules) {
      defaultCompiledRules = compileNormalizationRules(DEFAULT_NORMALIZATION_RULES);
    }
    return defaultCompiledRules;
  }

  const cached = compiledRulesCache.get(rules);
  if (cached) {
    return cached;
  }

  const placeholderPrefixes = (
    rules.placeholder_prefixes?.length
      ? rules.placeholder_prefixes
      : DEFAULT_NORMALIZATION_RULES.placeholder_prefixes!
  ).map((p) => p.toUpperCase());

  const enumMappings = new Map<string, string>();
  const rawEnums = rules.enum_mappings ?? DEFAULT_NORMALIZATION_RULES.enum_mappings!;
  for (const [k, v] of Object.entries(rawEnums)) {
    if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim()) {
      enumMappings.set(k.trim().toUpperCase(), v.trim());
    }
  }

  const rawPrefixes =
    rules.prefix_strip_patterns ?? DEFAULT_NORMALIZATION_RULES.prefix_strip_patterns!;
  const prefixStripPatterns: RegExp[] = [];
  for (const p of rawPrefixes) {
    const compiled = safeCompileRegExp(p, "i");
    if (compiled) {
      prefixStripPatterns.push(compiled);
    }
  }

  const rawSuffixes =
    rules.suffix_strip_patterns ?? DEFAULT_NORMALIZATION_RULES.suffix_strip_patterns!;
  const suffixStripPatterns: CompiledSuffixRule[] = [];
  for (const s of rawSuffixes) {
    const compiled = safeCompileRegExp(s.pattern, "i");
    if (compiled) {
      suffixStripPatterns.push({
        regex: compiled,
        ...(typeof s.capture_thinking_tier_group === "number"
          ? { captureTierGroup: s.capture_thinking_tier_group }
          : {}),
      });
    }
  }

  const rawVersionRules =
    rules.version_format_rules ?? DEFAULT_NORMALIZATION_RULES.version_format_rules!;
  const versionFormatRules: CompiledVersionRule[] = [];
  for (const vr of rawVersionRules) {
    const compiled = safeCompileRegExp(vr.pattern, "");
    if (compiled && typeof vr.replace === "string") {
      versionFormatRules.push({ regex: compiled, replace: vr.replace });
    }
  }

  const fallbackPricing: FallbackPricingConfig =
    rules.fallback_pricing &&
    rules.fallback_pricing.default &&
    Array.isArray(rules.fallback_pricing.rules)
      ? rules.fallback_pricing
      : DEFAULT_FALLBACK_PRICING;

  const result: CompiledNormalizationRules = {
    placeholderPrefixes,
    enumMappings,
    prefixStripPatterns,
    suffixStripPatterns,
    versionFormatRules,
    fallbackPricing,
  };
  compiledRulesCache.set(rules, result);
  return result;
}

function stripVariantAndDateSuffixes(
  modelId: string,
  compiled: CompiledNormalizationRules,
): {
  stripped: string;
  thinkingTier?: string;
} {
  let normalized = modelId.trim().toLowerCase();
  let thinkingTier: string | undefined;
  let prev = "";

  while (normalized !== prev) {
    prev = normalized;
    for (const rule of compiled.suffixStripPatterns) {
      const m = normalized.match(rule.regex);
      if (m) {
        if (
          !thinkingTier &&
          typeof rule.captureTierGroup === "number" &&
          m[rule.captureTierGroup]
        ) {
          thinkingTier = m[rule.captureTierGroup]!.toLowerCase();
        }
        normalized = normalized.replace(rule.regex, "");
        break;
      }
    }
  }

  return { stripped: normalized, thinkingTier };
}

function normalizeModelCore(
  raw: string,
  rules?: NormalizationRules,
): NormalizedModelInfo {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") {
    return { canonicalId: "unknown", isPlaceholder: false };
  }

  const compiled = compileNormalizationRules(rules);
  const upper = trimmed.toUpperCase();
  if (compiled.placeholderPrefixes.some((prefix) => upper.startsWith(prefix))) {
    return { canonicalId: trimmed, isPlaceholder: true };
  }
  const enumMapped = compiled.enumMappings.get(upper);
  if (enumMapped) {
    return { canonicalId: enumMapped, isPlaceholder: false };
  }

  // Step 2: Strip resource path prefixes and runtime/version suffixes
  let withoutPath = trimmed;
  for (const prefixRegex of compiled.prefixStripPatterns) {
    withoutPath = withoutPath.replace(prefixRegex, "");
  }
  const { stripped, thinkingTier } = stripVariantAndDateSuffixes(withoutPath, compiled);

  // Step 3: Apply version format rules
  let formatted = stripped;
  for (const vRule of compiled.versionFormatRules) {
    formatted = formatted.replace(vRule.regex, vRule.replace);
  }

  return {
    canonicalId: formatted || "unknown",
    ...(thinkingTier ? { thinkingTier } : {}),
    isPlaceholder: false,
  };
}

export function normalizeModelInfo(
  raw: string,
  catalog: ModelEntry[] = [],
  rules?: NormalizationRules,
): NormalizedModelInfo {
  const core = normalizeModelCore(raw, rules);
  if (core.isPlaceholder || core.canonicalId === "unknown" || catalog.length === 0) {
    return core;
  }
  const matched = findModelEntry(core.canonicalId, catalog, rules);
  if (matched) {
    return {
      canonicalId: matched.id,
      ...(core.thinkingTier ? { thinkingTier: core.thinkingTier } : {}),
      isPlaceholder: false,
    };
  }
  return core;
}

export function normalizeModelId(
  raw: string,
  catalog: ModelEntry[] = [],
  rules?: NormalizationRules,
): string {
  return normalizeModelInfo(raw, catalog, rules).canonicalId;
}

export function isZeroTokenUnknownLifecycleEvent(r: {
  model?: string;
  input_tokens: number;
  cache_read_tokens?: number;
  output_tokens: number;
}): boolean {
  const m = (r.model ?? "").trim().toLowerCase();
  return (
    (m === "" || m === "unknown") &&
    r.input_tokens === 0 &&
    (r.cache_read_tokens ?? 0) === 0 &&
    r.output_tokens === 0
  );
}

function extractGeminiMajorMinor(modelId: string): string | null {
  const match = modelId.toLowerCase().match(/gemini-(\d+(?:[.-]\d+)?)/);
  return match ? match[1]!.replace("-", ".") : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchExactEntry(candidateLower: string, catalog: ModelEntry[]): ModelEntry | undefined {
  const exactId = catalog.find(
    (m) =>
      m.id.toLowerCase() === candidateLower ||
      m.api_model_id.toLowerCase() === candidateLower ||
      Boolean(m.aliases?.some((a) => a.toLowerCase() === candidateLower)),
  );
  if (exactId) return exactId;

  return catalog.find(
    (m) =>
      m.display_name.toLowerCase() === candidateLower ||
      (m.codename && m.codename.toLowerCase() === candidateLower),
  );
}

export function findModelEntry(
  modelId: string,
  catalog: ModelEntry[],
  rules?: NormalizationRules,
): ModelEntry | undefined {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return undefined;

  // 1. Exact match on id / api_model_id / aliases / display_name / codename
  const exact = matchExactEntry(lower, catalog);
  if (exact) return exact;

  // 2. Normalized exact match (enum/path/suffix/dot-version)
  const core = normalizeModelCore(modelId, rules);
  if (core.isPlaceholder || core.canonicalId === "unknown") {
    return undefined;
  }
  const normalizedLower = core.canonicalId.toLowerCase();
  if (normalizedLower !== lower) {
    const normalizedExact = matchExactEntry(normalizedLower, catalog);
    if (normalizedExact) return normalizedExact;
  }

  // 3. Prefix match on id / api_model_id / aliases (prefer longest match, avoid flash-lite mismatch)
  const isLiteVariant =
    normalizedLower.includes("-lite") || normalizedLower.endsWith("lite");
  const prefixCandidates = catalog
    .map((m) => {
      const mId = m.id.toLowerCase();
      const mApiId = m.api_model_id.toLowerCase();
      const aliases = (m.aliases ?? []).map((a) => a.toLowerCase());
      if (
        isLiteVariant &&
        !mId.includes("lite") &&
        !mApiId.includes("lite") &&
        !aliases.some((a) => a.includes("lite"))
      ) {
        return null;
      }
      const matchedLengths = [mId, mApiId, ...aliases]
        .filter((cand) => cand.length > 0 && normalizedLower.startsWith(`${cand}-`))
        .map((cand) => cand.length);
      if (matchedLengths.length === 0) return null;
      return { entry: m, maxMatchLen: Math.max(...matchedLengths) };
    })
    .filter((x): x is { entry: ModelEntry; maxMatchLen: number } => x !== null)
    .sort((a, b) => b.maxMatchLen - a.maxMatchLen || b.entry.id.length - a.entry.id.length);
  if (prefixCandidates.length > 0) return prefixCandidates[0]!.entry;

  // 4. Restricted codename match: only non-generic codenames without version conflict
  const inputVersion = extractGeminiMajorMinor(normalizedLower);
  return catalog.find((m) => {
    if (!m.codename) return false;
    const codeLower = m.codename.toLowerCase();
    if (GENERIC_CODENAMES.has(codeLower)) return false;

    const entryVersion = extractGeminiMajorMinor(m.api_model_id || m.id);
    if (inputVersion && entryVersion && inputVersion !== entryVersion) {
      return false;
    }

    const boundaryRegex = new RegExp(
      `(?:^|[-_\\s.])${escapeRegExp(codeLower)}(?:$|[-_\\s.])`,
    );
    return boundaryRegex.test(normalizedLower);
  });
}

export function findModelPricing(
  modelId: string,
  catalog: ModelEntry[],
  rules?: NormalizationRules,
): { input: number; cachedInput: number; output: number; tier: string } {
  const core = normalizeModelCore(modelId, rules);
  if (core.isPlaceholder) {
    return { input: 0, cachedInput: 0, output: 0, tier: "unknown" };
  }

  const partial = findModelEntry(core.canonicalId, catalog, rules);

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

  const compiled = compileNormalizationRules(rules);
  const lower = modelId.toLowerCase();
  const canonicalLower = core.canonicalId.toLowerCase();

  for (const rule of compiled.fallbackPricing.rules) {
    if (
      rule.match_any.some((kw) => {
        const k = kw.toLowerCase();
        return lower.includes(k) || canonicalLower.includes(k);
      })
    ) {
      const input = rule.input_per_1m_usd;
      const cachedInput =
        typeof rule.cached_input_per_1m_usd === "number"
          ? rule.cached_input_per_1m_usd
          : input * (rule.cached_ratio ?? 0.25);
      return {
        input,
        cachedInput,
        output: rule.output_per_1m_usd,
        tier: rule.tier,
      };
    }
  }

  const def = compiled.fallbackPricing.default;
  const defInput = def.input_per_1m_usd;
  const defCached =
    typeof def.cached_input_per_1m_usd === "number"
      ? def.cached_input_per_1m_usd
      : defInput * (def.cached_ratio ?? 0.25);
  return {
    input: defInput,
    cachedInput: defCached,
    output: def.output_per_1m_usd,
    tier: def.tier ?? "medium",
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
  rules?: NormalizationRules,
): {
  pricing: { input: number; cachedInput: number; output: number; tier: string };
  inputUsd: number;
  cacheSavingsUsd: number;
  outputUsd: number;
  totalUsd: number;
} {
  const pricing = findModelPricing(params.model, catalog, rules);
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
    normalizationRules?: NormalizationRules;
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

  const kindMap = new Map<
    SessionKindBreakdownKey,
    {
      sessions: Set<string>;
      recordCount: number;
      uncachedInput: number;
      cacheRead: number;
      output: number;
      usd: number;
      coldStartRequests: number;
    }
  >();
  const subagentSessionsAll = new Set<string>();
  const subagentSessionsInherit = new Set<string>();
  const subagentSessions150k = new Set<string>();
  const subagentSessions200k = new Set<string>();
  const subagentTypeMap = new Map<
    string,
    {
      sessions: Set<string>;
      recordCount: number;
      totalTokens: number;
      usd: number;
    }
  >();

  const classifyRecordKind = (r: UsageRecord): SessionKindBreakdownKey => {
    if (
      r.session_kind === "agy_monitor" ||
      r.data_quality === "estimated_from_cli_log"
    ) {
      const m = r.model.toLowerCase();
      if (m.includes("flash-lite") || m.includes("flash_lite")) {
        return "agy_monitor_flash_lite";
      }
      return "agy_monitor_sonar";
    }
    if (r.session_kind === "agy_checkpoint") {
      return "agy_checkpoint";
    }
    if (r.session_kind === "user_subagent") {
      return "user_subagent";
    }
    return "parent";
  };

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

    const rules = options.normalizationRules;
    const matchedEntry = findModelEntry(r.model, catalog, rules);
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

    if (!isZeroTokenUnknownLifecycleEvent(r)) {
      const canonicalModel = normalizeModelId(r.model, catalog, rules);
      const agg = modelMap.get(canonicalModel) ?? {
        requests: 0,
        uncachedInput: 0,
        cacheRead: 0,
        output: 0,
      };
      agg.requests += 1;
      agg.uncachedInput += uncached;
      agg.cacheRead += cacheRead;
      agg.output += r.output_tokens;
      modelMap.set(canonicalModel, agg);
    }

    const kindKey = classifyRecordKind(r);
    const kAgg = kindMap.get(kindKey) ?? {
      sessions: new Set<string>(),
      recordCount: 0,
      uncachedInput: 0,
      cacheRead: 0,
      output: 0,
      usd: 0,
      coldStartRequests: 0,
    };
    kAgg.sessions.add(sessionKey);
    kAgg.recordCount += 1;
    kAgg.uncachedInput += uncached;
    kAgg.cacheRead += cacheRead;
    kAgg.output += r.output_tokens;
    if (reqTotalInput > 0 && cacheRead === 0) {
      kAgg.coldStartRequests += 1;
    }
    if (!isZeroTokenUnknownLifecycleEvent(r)) {
      const recCost = estimateTokenCosts(
        {
          model: r.model,
          uncachedInputTokens: uncached,
          cacheReadTokens: cacheRead,
          outputTokens: r.output_tokens,
        },
        catalog,
        rules,
      );
      kAgg.usd += recCost.inputUsd + recCost.outputUsd;

      if (kindKey === "user_subagent") {
        subagentSessionsAll.add(sessionKey);
        if (
          r.requested_model_tier === "inherit" ||
          r.requested_model_tier === "omitted"
        ) {
          subagentSessionsInherit.add(sessionKey);
        }
        if (reqTotalInput >= 150_000) {
          subagentSessions150k.add(sessionKey);
        }
        if (reqTotalInput >= 200_000) {
          subagentSessions200k.add(sessionKey);
        }
        const stKey = r.subagent_type || "unknown";
        const stAgg = subagentTypeMap.get(stKey) ?? {
          sessions: new Set<string>(),
          recordCount: 0,
          totalTokens: 0,
          usd: 0,
        };
        stAgg.sessions.add(sessionKey);
        stAgg.recordCount += 1;
        stAgg.totalTokens += reqTotalInput + r.output_tokens;
        stAgg.usd += recCost.inputUsd + recCost.outputUsd;
        subagentTypeMap.set(stKey, stAgg);
      }
    }
    kindMap.set(kindKey, kAgg);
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
      options.normalizationRules,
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

  const KIND_ORDER: SessionKindBreakdownKey[] = [
    "parent",
    "user_subagent",
    "agy_monitor_sonar",
    "agy_monitor_flash_lite",
    "agy_checkpoint",
  ];
  const bySessionKind: SessionKindBreakdown[] = KIND_ORDER.map((kind) => {
    const k = kindMap.get(kind);
    if (!k) {
      return {
        session_kind: kind,
        session_count: 0,
        record_count: 0,
        uncached_input_tokens: 0,
        cache_read_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cache_hit_rate_pct: 0,
        estimated_total_usd: 0,
        cost_share_pct: 0,
        cold_start_requests: 0,
      };
    }
    const kInput = k.uncachedInput + k.cacheRead;
    const kTotal = kInput + k.output;
    return {
      session_kind: kind,
      session_count: k.sessions.size,
      record_count: k.recordCount,
      uncached_input_tokens: k.uncachedInput,
      cache_read_tokens: k.cacheRead,
      input_tokens: kInput,
      output_tokens: k.output,
      total_tokens: kTotal,
      cache_hit_rate_pct:
        kInput > 0 ? Math.round((k.cacheRead / kInput) * 1000) / 10 : 0,
      estimated_total_usd: round4(k.usd),
      cost_share_pct:
        totalUsd > 0 ? Math.round((k.usd / totalUsd) * 1000) / 10 : 0,
      cold_start_requests: k.coldStartRequests,
    };
  });

  const subagentSummary: SubagentSummary | undefined =
    subagentSessionsAll.size > 0
      ? {
          session_count: subagentSessionsAll.size,
          record_count: kindMap.get("user_subagent")?.recordCount ?? 0,
          inherit_share_pct:
            Math.round(
              (subagentSessionsInherit.size / subagentSessionsAll.size) * 1000,
            ) / 10,
          bloated_subagent_count_150k: subagentSessions150k.size,
          bloated_subagent_count_200k: subagentSessions200k.size,
          top_subagent_types: [...subagentTypeMap.entries()]
            .map(([st, v]) => ({
              subagent_type: st,
              session_count: v.sessions.size,
              record_count: v.recordCount,
              total_tokens: v.totalTokens,
              estimated_total_usd: round4(v.usd),
            }))
            .sort((a, b) => b.estimated_total_usd - a.estimated_total_usd)
            .slice(0, 5),
        }
      : undefined;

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
    by_session_kind: bySessionKind,
    ...(subagentSummary ? { subagent_summary: subagentSummary } : {}),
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
