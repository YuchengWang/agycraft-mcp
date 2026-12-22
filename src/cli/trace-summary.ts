import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readUsageRecords, type UsageRecord } from "../collectors/agy-hook.js";
import { detectAuthContext } from "../collectors/auth-detector.js";
import { queryRollups } from "../storage/rollups.js";
import { formatShanghaiDate, getTraceDir } from "../utils/trace-logger.js";
import {
  collectAnomalySummary,
  formatAnomalySummaryLines,
  type AnomalySummaryReport,
} from "../analyzers/anomaly-summary.js";

export interface TraceSummaryOptions {
  date?: string;
  baseline?: string;
  agycraftTraceDir?: string;
  agyFastTraceDir?: string;
  usageLogPath?: string;
  anomalyStateDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}

export interface DayTraceSummary {
  date: string;
  usage_requests: number;
  total_input_tokens: number;
  avg_input_tokens: number;
  cache_hit_rate_pct: number;
  long_sessions_150k: number;
  subagents_150k: number;
  subagents_200k: number;
  agy_fast_events: number;
  agy_fast_blocks: number;
  agy_fast_warns: number;
  agy_fast_saved_bytes: number;
  agy_fast_rules: Record<string, number>;
  agycraft_hook_checks: number;
  agycraft_advices_notified: number;
  agycraft_advices_adopted: number;
  agycraft_adoption_rate_pct: number;
  avg_turns_to_adopt: number | null;
  agycraft_hook_guards: number;
  subagent_guard_blocks: number;
  compaction_events: number;
  compaction_saved_tokens: number;
  compaction_avg_drop_pct: number | null;
  compaction_post_cache_hit_pct: number | null;
  compaction_re_bloat_count: number;
  est_http_upload_mb: number;
  est_http_download_mb: number;
}

interface RollupDayBucket {
  bucket: string;
  requests: number;
  input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  cache_hit_rate_pct: number;
}

export interface TraceSummaryReport {
  date: string;
  baseline: string;
  current: DayTraceSummary;
  baseline_summary: DayTraceSummary;
  anomaly_summary?: AnomalySummaryReport;
}

export function getAgyFastTraceDir(): string {
  const override = process.env.AGY_FAST_TRACE_DIR;
  if (override && override.trim().length > 0) {
    return resolve(override.trim());
  }
  return join(homedir(), ".cache", "agy-fast", "traces");
}

export function shiftShanghaiDate(dateStr: string, deltaDays: number): string {
  const baseMs = Date.parse(`${dateStr}T12:00:00+08:00`);
  if (Number.isNaN(baseMs)) {
    return formatShanghaiDate(Date.now() + deltaDays * 86_400_000);
  }
  return formatShanghaiDate(baseMs + deltaDays * 86_400_000);
}

async function readJsonlFile(filePath: string): Promise<Array<Record<string, unknown>>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return [];
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed JSONL lines
    }
  }
  return rows;
}

function summarizeUsageForDate(
  records: UsageRecord[],
  date: string,
): {
  requests: number;
  totalInputTokens: number;
  avgInputTokens: number;
  cacheHitRatePct: number;
  longSessions150k: number;
  subagents150k: number;
  subagents200k: number;
} {
  let requests = 0;
  let totalUncached = 0;
  let totalCacheRead = 0;
  const sessionPeak = new Map<string, { peak: number; isSubagent: boolean }>();

  for (const r of records) {
    const tsMs = Date.parse(r.ts);
    if (Number.isNaN(tsMs) || formatShanghaiDate(tsMs) !== date) {
      continue;
    }
    requests += 1;
    const cacheRead = r.cache_read_tokens ?? 0;
    totalUncached += r.input_tokens;
    totalCacheRead += cacheRead;
    const reqInput = r.input_tokens + cacheRead;
    const cur = sessionPeak.get(r.session_hash) ?? {
      peak: 0,
      isSubagent: r.session_kind === "user_subagent",
    };
    if (reqInput > cur.peak) {
      cur.peak = reqInput;
    }
    if (r.session_kind === "user_subagent") {
      cur.isSubagent = true;
    }
    sessionPeak.set(r.session_hash, cur);
  }

  const totalInputTokens = totalUncached + totalCacheRead;
  const avgInputTokens = requests > 0 ? Math.round(totalInputTokens / requests) : 0;
  const cacheHitRatePct =
    totalInputTokens > 0
      ? Math.round((totalCacheRead / totalInputTokens) * 1000) / 10
      : 0;

  let longSessions150k = 0;
  let subagents150k = 0;
  let subagents200k = 0;

  for (const s of sessionPeak.values()) {
    if (s.isSubagent) {
      if (s.peak >= 150_000) subagents150k += 1;
      if (s.peak >= 200_000) subagents200k += 1;
    } else if (s.peak >= 150_000) {
      longSessions150k += 1;
    }
  }

  return {
    requests,
    totalInputTokens,
    avgInputTokens,
    cacheHitRatePct,
    longSessions150k,
    subagents150k,
    subagents200k,
  };
}

export async function summarizeDay(
  date: string,
  allUsageRecords: UsageRecord[],
  options?: {
    agycraftTraceDir?: string;
    agyFastTraceDir?: string;
    rollupBucket?: RollupDayBucket;
  },
): Promise<DayTraceSummary> {
  const agycraftDir = options?.agycraftTraceDir ?? getTraceDir();
  const agyFastDir = options?.agyFastTraceDir ?? getAgyFastTraceDir();

  const [agycraftRows, agyFastRows] = await Promise.all([
    readJsonlFile(join(agycraftDir, `${date}.jsonl`)),
    readJsonlFile(join(agyFastDir, `${date}.jsonl`)),
  ]);

  let usage = summarizeUsageForDate(allUsageRecords, date);
  const rb = options?.rollupBucket;
  if (rb && rb.requests > 0 && (usage.requests === 0 || (usage.totalInputTokens === 0 && rb.input_tokens > 0))) {
    usage = {
      ...usage,
      requests: Math.max(usage.requests, rb.requests),
      totalInputTokens: rb.input_tokens,
      avgInputTokens: Math.round(rb.input_tokens / rb.requests),
      cacheHitRatePct: rb.cache_hit_rate_pct,
    };
  }

  let agyFastBlocks = 0;
  let agyFastWarns = 0;
  let agyFastSavedBytes = 0;
  const agyFastRules: Record<string, number> = {};

  for (const row of agyFastRows) {
    const decision = typeof row.decision === "string" ? row.decision : "";
    const rule = typeof row.rule === "string" ? row.rule : "unknown";
    if (decision === "deny" || decision === "ask") {
      agyFastBlocks += 1;
      agyFastRules[rule] = (agyFastRules[rule] ?? 0) + 1;
    } else if (decision === "warn") {
      agyFastWarns += 1;
      agyFastRules[rule] = (agyFastRules[rule] ?? 0) + 1;
    }
    if (typeof row.saved_bytes_est === "number" && Number.isFinite(row.saved_bytes_est)) {
      agyFastSavedBytes += Math.max(0, row.saved_bytes_est);
    }
  }

  let hookChecks = 0;
  let advicesNotified = 0;
  let advicesAdopted = 0;
  let totalTurnsToAdopt = 0;
  let hookGuards = 0;
  let subagentGuardBlocks = 0;
  let estUploadBytes = 0;
  let estDownloadBytes = 0;
  let compactionEvents = 0;
  let compactionBeforeSum = 0;
  let compactionSavedTokens = 0;
  const compactTimestampsBySession = new Map<string, number[]>();
  const hookChecksBySession = new Map<
    string,
    Array<{ ts: number; tokens: number; cacheHitPct: number }>
  >();

  for (const row of agycraftRows) {
    const stage = typeof row.stage === "string" ? row.stage : "";
    const sessionHash = typeof row.session_hash === "string" ? row.session_hash : "";
    const tsVal = typeof row.ts === "number" && Number.isFinite(row.ts) ? row.ts : 0;
    if (stage === "hook_check") {
      hookChecks += 1;
      if (row.should_notify === true) {
        advicesNotified += 1;
      }
      if (sessionHash && tsVal > 0) {
        const list = hookChecksBySession.get(sessionHash) ?? [];
        list.push({
          ts: tsVal,
          tokens:
            typeof row.current_input_tokens === "number" &&
            Number.isFinite(row.current_input_tokens)
              ? row.current_input_tokens
              : 0,
          cacheHitPct:
            typeof row.recent_cache_hit_pct === "number" &&
            Number.isFinite(row.recent_cache_hit_pct)
              ? row.recent_cache_hit_pct
              : 0,
        });
        hookChecksBySession.set(sessionHash, list);
      }
    } else if (stage === "lifecycle_outcome") {
      if (row.outcome === "compact_adopted") {
        advicesAdopted += 1;
        compactionEvents += 1;
        if (typeof row.turns_to_adopt === "number" && Number.isFinite(row.turns_to_adopt)) {
          totalTurnsToAdopt += Math.max(0, row.turns_to_adopt);
        }
        if (typeof row.tokens_before === "number" && Number.isFinite(row.tokens_before)) {
          compactionBeforeSum += Math.max(0, row.tokens_before);
        }
        if (typeof row.tokens_dropped === "number" && Number.isFinite(row.tokens_dropped)) {
          compactionSavedTokens += Math.max(0, row.tokens_dropped);
        }
        if (sessionHash && tsVal > 0) {
          const tsList = compactTimestampsBySession.get(sessionHash) ?? [];
          tsList.push(tsVal);
          compactTimestampsBySession.set(sessionHash, tsList);
        }
      }
    } else if (stage === "hook_guard") {
      hookGuards += 1;
      if (row.is_interactive === false && row.guard_decision === "force_ask") {
        subagentGuardBlocks += 1;
      }
    }

    if (
      typeof row.est_http_upload_bytes === "number" &&
      Number.isFinite(row.est_http_upload_bytes)
    ) {
      estUploadBytes += Math.max(0, row.est_http_upload_bytes);
    }
    if (
      typeof row.est_http_download_bytes === "number" &&
      Number.isFinite(row.est_http_download_bytes)
    ) {
      estDownloadBytes += Math.max(0, row.est_http_download_bytes);
    }
  }

  const adoptionRatePct =
    advicesNotified > 0
      ? Math.min(100, Math.round((advicesAdopted / advicesNotified) * 1000) / 10)
      : 0;
  const avgTurnsToAdopt =
    advicesAdopted > 0
      ? Math.round((totalTurnsToAdopt / advicesAdopted) * 10) / 10
      : null;

  let postCacheSum = 0;
  let postCacheSamples = 0;
  let compactionReBloatCount = 0;
  for (const [sessionHash, compactTsList] of compactTimestampsBySession.entries()) {
    const checks = (hookChecksBySession.get(sessionHash) ?? []).sort(
      (a, b) => a.ts - b.ts,
    );
    for (const compactTs of compactTsList) {
      const postChecks = checks.filter((c) => c.ts >= compactTs).slice(0, 5);
      for (const pc of postChecks.slice(0, 3)) {
        postCacheSum += pc.cacheHitPct;
        postCacheSamples += 1;
      }
      if (postChecks.some((pc) => pc.tokens >= 150_000)) {
        compactionReBloatCount += 1;
      }
    }
  }
  const compactionAvgDropPct =
    compactionBeforeSum > 0
      ? Math.round((compactionSavedTokens / compactionBeforeSum) * 1000) / 10
      : null;
  const compactionPostCacheHitPct =
    postCacheSamples > 0
      ? Math.round((postCacheSum / postCacheSamples) * 10) / 10
      : null;

  const fallbackUploadBytes =
    estUploadBytes > 0 ? estUploadBytes : usage.totalInputTokens * 4.5;
  const fallbackDownloadBytes =
    estDownloadBytes > 0
      ? estDownloadBytes
      : (options?.rollupBucket?.output_tokens ?? 0) * 4;

  return {
    date,
    usage_requests: usage.requests,
    total_input_tokens: usage.totalInputTokens,
    avg_input_tokens: usage.avgInputTokens,
    cache_hit_rate_pct: usage.cacheHitRatePct,
    long_sessions_150k: usage.longSessions150k,
    subagents_150k: usage.subagents150k,
    subagents_200k: usage.subagents200k,
    agy_fast_events: agyFastRows.length,
    agy_fast_blocks: agyFastBlocks,
    agy_fast_warns: agyFastWarns,
    agy_fast_saved_bytes: agyFastSavedBytes,
    agy_fast_rules: agyFastRules,
    agycraft_hook_checks: hookChecks,
    agycraft_advices_notified: advicesNotified,
    agycraft_advices_adopted: advicesAdopted,
    agycraft_adoption_rate_pct: adoptionRatePct,
    avg_turns_to_adopt: avgTurnsToAdopt,
    agycraft_hook_guards: hookGuards,
    subagent_guard_blocks: subagentGuardBlocks,
    compaction_events: compactionEvents,
    compaction_saved_tokens: compactionSavedTokens,
    compaction_avg_drop_pct: compactionAvgDropPct,
    compaction_post_cache_hit_pct: compactionPostCacheHitPct,
    compaction_re_bloat_count: compactionReBloatCount,
    est_http_upload_mb: Math.round((fallbackUploadBytes / (1024 * 1024)) * 100) / 100,
    est_http_download_mb: Math.round((fallbackDownloadBytes / (1024 * 1024)) * 100) / 100,
  };
}

export async function runTraceSummary(
  options?: TraceSummaryOptions,
): Promise<TraceSummaryReport> {
  const nowMs = options?.nowMs ?? Date.now();
  const date = options?.date?.trim() || formatShanghaiDate(nowMs);
  const baseline = options?.baseline?.trim() || shiftShanghaiDate(date, -1);

  const usageRecords = await readUsageRecords({
    ...(options?.usageLogPath ? { logPath: options.usageLogPath } : {}),
  });

  const rollupByDate = new Map<string, RollupDayBucket>();
  if (!options?.usageLogPath) {
    try {
      const authContext = await detectAuthContext();
      const rollupRes = await queryRollups({
        window: "30d",
        granularity: "daily",
        timezone: "Asia/Shanghai",
        product: "all",
        scope: "global",
        authMode: "all",
        readonly: true,
        transcriptAuthMode: authContext.active_auth_mode,
        hasMixedAuth: authContext.has_mixed_auth,
        nowMs,
      });
      for (const b of rollupRes.time_series) {
        rollupByDate.set(b.bucket, b);
      }
    } catch {
      // Fallback gracefully if rollup query is unavailable
    }
  }

  const [current, baselineSummary] = await Promise.all([
    summarizeDay(date, usageRecords, {
      agycraftTraceDir: options?.agycraftTraceDir,
      agyFastTraceDir: options?.agyFastTraceDir,
      rollupBucket: rollupByDate.get(date),
    }),
    summarizeDay(baseline, usageRecords, {
      agycraftTraceDir: options?.agycraftTraceDir,
      agyFastTraceDir: options?.agyFastTraceDir,
      rollupBucket: rollupByDate.get(baseline),
    }),
  ]);

  const anomalySummary = await collectAnomalySummary({
    nowMs,
    locale: "zh",
    ...(options?.anomalyStateDir ? { stateDir: options.anomalyStateDir } : {}),
    ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options?.env ? { env: options.env } : {}),
  });

  return {
    date,
    baseline,
    current,
    baseline_summary: baselineSummary,
    anomaly_summary: anomalySummary,
  };
}

function formatTokensHuman(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

function formatBytesHuman(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatTraceSummaryReport(report: TraceSummaryReport): string {
  const cur = report.current;
  const base = report.baseline_summary;

  const rows: Array<[string, string, string]> = [
    ["agy 请求数", String(base.usage_requests), String(cur.usage_requests)],
    [
      "input_tokens 总量",
      formatTokensHuman(base.total_input_tokens),
      formatTokensHuman(cur.total_input_tokens),
    ],
    [
      "单请求平均 input_tokens",
      formatTokensHuman(base.avg_input_tokens),
      formatTokensHuman(cur.avg_input_tokens),
    ],
    ["KV Cache 命中率", `${base.cache_hit_rate_pct}%`, `${cur.cache_hit_rate_pct}%`],
    [
      ">=150K 主会话数",
      String(base.long_sessions_150k),
      String(cur.long_sessions_150k),
    ],
    [
      "子代理 >=150K / >=200K",
      `${base.subagents_150k} / ${base.subagents_200k}`,
      `${cur.subagents_150k} / ${cur.subagents_200k}`,
    ],
    [
      "agy-fast 拦截 / 告警",
      `${base.agy_fast_blocks} / ${base.agy_fast_warns}`,
      `${cur.agy_fast_blocks} / ${cur.agy_fast_warns}`,
    ],
    [
      "agy-fast 省下冗余载荷",
      formatBytesHuman(base.agy_fast_saved_bytes),
      formatBytesHuman(cur.agy_fast_saved_bytes),
    ],
    [
      "agycraft /compact 建议采纳",
      `${base.agycraft_advices_adopted}/${base.agycraft_advices_notified} (${base.agycraft_adoption_rate_pct}%)`,
      `${cur.agycraft_advices_adopted}/${cur.agycraft_advices_notified} (${cur.agycraft_adoption_rate_pct}%)`,
    ],
    [
      "hook-guard 子代理拦截",
      String(base.subagent_guard_blocks),
      String(cur.subagent_guard_blocks),
    ],
    [
      "/compact 减负 ROI (降幅/再膨胀)",
      base.compaction_events > 0
        ? `${formatTokensHuman(base.compaction_saved_tokens)} (-${base.compaction_avg_drop_pct ?? 0}%, re-bloat:${base.compaction_re_bloat_count})`
        : "-",
      cur.compaction_events > 0
        ? `${formatTokensHuman(cur.compaction_saved_tokens)} (-${cur.compaction_avg_drop_pct ?? 0}%, re-bloat:${cur.compaction_re_bloat_count})`
        : "-",
    ],
    [
      "估算 HTTP 上行流量",
      `${base.est_http_upload_mb} MB`,
      `${cur.est_http_upload_mb} MB`,
    ],
  ];

  const lines = [
    `agycraft trace-summary (${report.date} vs baseline ${report.baseline})`,
    "",
    `| 指标 | 基线 (${report.baseline}) | 目标日 (${report.date}) |`,
    "| :--- | ---: | ---: |",
    ...rows.map(([k, b, c]) => `| ${k} | ${b} | ${c} |`),
  ];

  const ruleEntries = Object.entries(cur.agy_fast_rules).sort((a, b) => b[1] - a[1]);
  if (ruleEntries.length > 0) {
    lines.push(
      "",
      `agy-fast 规则明细 (${report.date}): ${ruleEntries.map(([r, c]) => `${r}=${c}`).join(", ")}`,
    );
  }

  const totalBlocks = cur.subagent_guard_blocks + cur.agy_fast_blocks;
  const blockDetail =
    cur.agy_fast_blocks > 0
      ? `${cur.subagent_guard_blocks} subagent, ${cur.agy_fast_blocks} agy-fast`
      : `${cur.subagent_guard_blocks} subagent`;
  lines.push(
    "",
    `╭─ agycraft-mcp Daily Receipt (${report.date} · 100% local) ──────────────`,
    `│ Requests: ${cur.usage_requests.toLocaleString()} | Tokens: ${formatTokensHuman(cur.total_input_tokens)} | Avg: ${formatTokensHuman(cur.avg_input_tokens)}/req | KV Hit: ${cur.cache_hit_rate_pct}%`,
    `│ Guardrails: ${totalBlocks} blocks (${blockDetail}) | Upload: ${cur.est_http_upload_mb} MB`,
    "│ Share your stats: npx -y agycraft-mcp@latest wrapped",
    "╰───────────────────────────────────────────────────────────────────────",
  );

  const anomaly = report.anomaly_summary;
  if (anomaly && (anomaly.total_markers > 0 || anomaly.active_count > 0)) {
    lines.push("", ...formatAnomalySummaryLines(anomaly, "zh"));
  }

  return lines.join("\n");
}
