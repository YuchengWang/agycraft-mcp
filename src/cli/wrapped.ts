import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveLocale, type SupportedLocale } from "../i18n.js";
import { checkAgycraftUpdate, getPackageVersion } from "../paths.js";
import type { CostSummaryWindow } from "../storage/rollups.js";
import { getTraceDir } from "../utils/trace-logger.js";
import { loadCachedOrBundledStatusSnapshot, runDoctorCost } from "./doctor.js";

export interface WrappedOptions {
  window?: CostSummaryWindow;
  lang?: string;
  traceDir?: string;
  nowMs?: number;
}

export interface WrappedReport {
  window: CostSummaryWindow;
  locale: SupportedLocale;
  total_requests: number;
  total_tokens: number;
  rate_limit_429_count: number;
  estimated_total_usd: number;
  estimated_cache_savings_usd: number;
  cache_hit_rate_pct: number;
  top_model: string | null;
  top_model_auth_mode: string | null;
  top_model_usd: number;
  subagent_guard_blocks: number;
  compact_adopted_count: number;
  compact_tokens_dropped: number;
  update_available?: {
    current_version: string;
    latest_version: string;
  };
}

function windowToDays(window: CostSummaryWindow): number {
  switch (window) {
    case "5h":
    case "24h":
      return 1;
    case "7d":
      return 7;
  }
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) {
    return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

async function collectTraceHighlights(
  traceDir: string,
  window: CostSummaryWindow,
  nowMs: number,
): Promise<{
  subagent_guard_blocks: number;
  compact_adopted_count: number;
  compact_tokens_dropped: number;
}> {
  const cutoffMs = nowMs - windowToDays(window) * 24 * 60 * 60 * 1000;
  let subagentGuardBlocks = 0;
  let compactAdoptedCount = 0;
  let compactTokensDropped = 0;

  let entries: string[] = [];
  try {
    entries = await readdir(traceDir);
  } catch {
    return {
      subagent_guard_blocks: 0,
      compact_adopted_count: 0,
      compact_tokens_dropped: 0,
    };
  }

  for (const name of entries) {
    if (!name.endsWith(".jsonl")) {
      continue;
    }
    try {
      const raw = await readFile(join(traceDir, name), "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const row = JSON.parse(trimmed) as Record<string, unknown>;
          const ts = typeof row.ts === "number" ? row.ts : 0;
          if (ts > 0 && ts < cutoffMs) {
            continue;
          }
          if (
            row.stage === "hook_guard" &&
            row.is_interactive === false &&
            row.guard_decision === "force_ask"
          ) {
            subagentGuardBlocks += 1;
          } else if (
            row.stage === "lifecycle_outcome" &&
            row.outcome === "compact_adopted"
          ) {
            compactAdoptedCount += 1;
            if (typeof row.tokens_dropped === "number" && Number.isFinite(row.tokens_dropped)) {
              compactTokensDropped += Math.max(0, row.tokens_dropped);
            }
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore unreadable file
    }
  }

  return {
    subagent_guard_blocks: subagentGuardBlocks,
    compact_adopted_count: compactAdoptedCount,
    compact_tokens_dropped: compactTokensDropped,
  };
}

export async function runWrapped(options?: WrappedOptions): Promise<WrappedReport> {
  const window: CostSummaryWindow = options?.window ?? "7d";
  const locale: SupportedLocale = resolveLocale(options?.lang, process.env);
  const nowMs = options?.nowMs ?? Date.now();
  const traceDir = options?.traceDir ?? getTraceDir();

  const [costReport, traceStats, statusSnap] = await Promise.all([
    runDoctorCost({ window }),
    collectTraceHighlights(traceDir, window, nowMs),
    loadCachedOrBundledStatusSnapshot(),
  ]);
  const updateNotice = statusSnap?.latest_versions
    ? checkAgycraftUpdate(statusSnap.latest_versions, getPackageVersion())
    : null;

  const totalUsd = costReport.auth_groups.reduce(
    (acc, g) => acc + g.estimated_total_usd,
    0,
  );
  const totalSaved = costReport.auth_groups.reduce(
    (acc, g) => acc + g.estimated_cache_savings_usd,
    0,
  );
  const weightedCachePct =
    costReport.total_requests > 0
      ? Math.round(
          (costReport.by_model_auth.reduce(
            (acc, r) => acc + r.cache_hit_rate_pct * r.requests,
            0,
          ) /
            costReport.total_requests) *
            10,
        ) / 10
      : 0;
  const topRow = [...costReport.by_model_auth].sort(
    (a, b) => b.estimated_total_usd - a.estimated_total_usd,
  )[0];

  return {
    window,
    locale,
    total_requests: costReport.total_requests,
    total_tokens: costReport.total_tokens,
    rate_limit_429_count: costReport.rate_limit_429_count,
    estimated_total_usd: Math.round(totalUsd * 100) / 100,
    estimated_cache_savings_usd: Math.round(totalSaved * 100) / 100,
    cache_hit_rate_pct: weightedCachePct,
    top_model: topRow?.model ?? null,
    top_model_auth_mode: topRow?.auth_mode ?? null,
    top_model_usd: topRow ? Math.round(topRow.estimated_total_usd * 100) / 100 : 0,
    ...traceStats,
    ...(updateNotice
      ? {
          update_available: {
            current_version: updateNotice.current_version,
            latest_version: updateNotice.latest_version,
          },
        }
      : {}),
  };
}

export function formatWrappedReport(report: WrappedReport): string {
  const isZh = report.locale === "zh";
  const tokLabel = formatCompactTokens(report.total_tokens);
  const compactDropLabel = formatCompactTokens(report.compact_tokens_dropped);
  const lines: string[] = [
    isZh
      ? `╭─ agycraft-mcp Wrapped (${report.window} · 100% 本地统计) ───────────────────`
      : `╭─ agycraft-mcp Wrapped (${report.window} · 100% Local) ───────────────────────`,
    isZh
      ? `│ 🔥 累计处理 : ${tokLabel} tokens (${report.total_requests.toLocaleString()} 次请求)`
      : `│ 🔥 Processed : ${tokLabel} tokens across ${report.total_requests.toLocaleString()} reqs`,
    isZh
      ? `│ 💰 缓存省钱 : ~$${report.estimated_cache_savings_usd.toFixed(2)} (KV 命中 ${report.cache_hit_rate_pct}% | 估算花费 ~$${report.estimated_total_usd.toFixed(2)})`
      : `│ 💰 Cache Saved: ~$${report.estimated_cache_savings_usd.toFixed(2)} (${report.cache_hit_rate_pct}% KV hit | est. ~$${report.estimated_total_usd.toFixed(2)})`,
    isZh
      ? `│ 🛡️ 护栏战绩 : ${report.subagent_guard_blocks} 次子代理熔断 | ${report.compact_adopted_count} 次压缩 (-${compactDropLabel} tok) | ${report.rate_limit_429_count}x 429`
      : `│ 🛡️ Guardrails : ${report.subagent_guard_blocks} subagent blocks | ${report.compact_adopted_count} compacts (-${compactDropLabel} tok) | ${report.rate_limit_429_count}x 429s`,
  ];

  if (report.top_model) {
    lines.push(
      isZh
        ? `│ 🏆 主力模型 : ${report.top_model} (${report.top_model_auth_mode ?? "auto"}) ~$${report.top_model_usd.toFixed(2)}`
        : `│ 🏆 Top Driver : ${report.top_model} (${report.top_model_auth_mode ?? "auto"}) ~$${report.top_model_usd.toFixed(2)}`,
    );
  }

  lines.push("│ ──────────────────────────────────────────────────────────────");
  if (report.update_available) {
    lines.push(
      isZh
        ? `│ 💡 发现新版本: v${report.update_available.latest_version} (当前 v${report.update_available.current_version}) -> agycraft-mcp upgrade`
        : `│ 💡 Update available: v${report.update_available.latest_version} (current v${report.update_available.current_version}) -> agycraft-mcp upgrade`,
    );
  }
  lines.push("│ Get yours: npx -y agycraft-mcp@latest wrapped");
  lines.push("╰───────────────────────────────────────────────────────────────");
  return lines.join("\n");
}
