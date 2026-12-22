import { constants as fsConstants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SupportedLocale } from "../i18n.js";
import type { AnomalyKind, AnomalyMarker } from "../utils/anomaly-bridge.js";

const ANOMALY_KINDS: readonly AnomalyKind[] = [
  "ttft_spike",
  "cache_collapse",
  "rate_limit_429",
];

export interface AnomalyKindSummary {
  kind: AnomalyKind;
  total: number;
  active: number;
  expired: number;
  max_consecutive: number;
  max_ttft_ms: number | null;
  min_cache_hit_pct: number | null;
  latest_detected_at: number | null;
}

export type AgyFastBridgeStatus = "not_installed" | "ready" | "degraded";

export interface AgyFastBridgeReport {
  detected: boolean;
  status: AgyFastBridgeStatus;
  plugin_version: string | null;
  state_dir_exists: boolean;
  state_dir_writable: boolean;
  state_dir_override: boolean;
  hooks_detected: boolean;
  hooks_signal: string | null;
  message: string;
  recommendation: string | null;
}

export interface AnomalySummaryReport {
  generated_at: string;
  state_dir_label: string;
  state_dir_override: boolean;
  state_dir_exists: boolean;
  total_markers: number;
  active_count: number;
  expired_count: number;
  skipped_invalid: number;
  by_kind: Record<AnomalyKind, AnomalyKindSummary>;
  latest_detected_at: number | null;
  agy_fast_bridge: AgyFastBridgeReport;
}

export interface AnomalySummaryOptions {
  stateDir?: string;
  nowMs?: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  locale?: SupportedLocale;
}

interface ResolvedStateDir {
  absolutePath: string;
  label: string;
  isOverride: boolean;
}

function resolveStateDirWithLabel(
  override: string | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedStateDir {
  const explicit = override?.trim();
  if (explicit) {
    return {
      absolutePath: explicit,
      label: "<custom-state-dir>",
      isOverride: true,
    };
  }
  const envDir = env.AGY_FAST_STATE_DIR?.trim();
  if (envDir) {
    return {
      absolutePath: envDir,
      label: "$AGY_FAST_STATE_DIR",
      isOverride: true,
    };
  }
  return {
    absolutePath: path.join(os.tmpdir(), "agy-fast-polling-guard"),
    label: "<tmpdir>/agy-fast-polling-guard",
    isOverride: false,
  };
}

function createEmptyKindSummary(kind: AnomalyKind): AnomalyKindSummary {
  return {
    kind,
    total: 0,
    active: 0,
    expired: 0,
    max_consecutive: 0,
    max_ttft_ms: null,
    min_cache_hit_pct: null,
    latest_detected_at: null,
  };
}

function isAnomalyKind(value: unknown): value is AnomalyKind {
  return typeof value === "string" && ANOMALY_KINDS.includes(value as AnomalyKind);
}

function parseAnomalyMarker(raw: string): AnomalyMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (!isAnomalyKind(rec.kind)) return null;
  if (typeof rec.detected_at !== "number" || !Number.isFinite(rec.detected_at)) {
    return null;
  }
  if (typeof rec.expires_at !== "number" || !Number.isFinite(rec.expires_at)) {
    return null;
  }
  const consecutive =
    typeof rec.consecutive === "number" &&
    Number.isFinite(rec.consecutive) &&
    rec.consecutive >= 0
      ? Math.trunc(rec.consecutive)
      : null;
  if (consecutive === null) return null;

  const ttftMs =
    typeof rec.ttft_ms === "number" && Number.isFinite(rec.ttft_ms) && rec.ttft_ms >= 0
      ? Math.round(rec.ttft_ms)
      : undefined;
  const cacheHitPct =
    typeof rec.cache_hit_pct === "number" &&
    Number.isFinite(rec.cache_hit_pct) &&
    rec.cache_hit_pct >= 0
      ? Math.round(rec.cache_hit_pct * 10) / 10
      : undefined;

  return {
    v: 1,
    kind: rec.kind,
    reason: typeof rec.reason === "string" ? rec.reason : "",
    consecutive,
    ...(ttftMs !== undefined ? { ttft_ms: ttftMs } : {}),
    ...(cacheHitPct !== undefined ? { cache_hit_pct: cacheHitPct } : {}),
    detected_at: rec.detected_at,
    expires_at: rec.expires_at,
  };
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function isReadableWritable(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function readPluginVersion(pluginJsonPath: string): Promise<{
  exists: boolean;
  version: string | null;
}> {
  let raw: string;
  try {
    raw = await readFile(pluginJsonPath, "utf8");
  } catch {
    return { exists: false, version: null };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).version === "string"
    ) {
      const version = ((parsed as Record<string, unknown>).version as string).trim();
      return { exists: true, version: version || null };
    }
  } catch {
    // plugin.json exists but cannot be parsed as JSON
  }
  return { exists: true, version: null };
}

async function detectHooksSignal(pluginDir: string): Promise<{
  detected: boolean;
  signal: string | null;
}> {
  const candidates = [
    path.join(pluginDir, "hooks.json"),
    path.join(pluginDir, "hooks", "hooks.json"),
  ];
  for (const candidate of candidates) {
    let raw: string;
    try {
      raw = await readFile(candidate, "utf8");
    } catch {
      continue;
    }
    const hasPreToolUse = /pre[-_]?tool[-_]?use/i.test(raw);
    const hasPollingGuard = /polling[-_]?guard/i.test(raw);
    if (hasPreToolUse && hasPollingGuard) {
      return { detected: true, signal: "pre-tool-use+polling-guard" };
    }
    if (hasPreToolUse) {
      return { detected: true, signal: "pre-tool-use" };
    }
    if (hasPollingGuard) {
      return { detected: true, signal: "polling-guard" };
    }
  }
  return { detected: false, signal: null };
}

async function probeAgyFastBridge(
  resolvedState: ResolvedStateDir,
  stateDirExists: boolean,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  locale: SupportedLocale,
): Promise<AgyFastBridgeReport> {
  const envPluginDir = env.AGY_FAST_PLUGIN_DIR?.trim();
  const pluginDir = envPluginDir
    ? envPluginDir
    : path.join(homeDir, ".gemini", "config", "plugins", "agy-fast");
  const pluginJsonPath = path.join(pluginDir, "plugin.json");

  const { exists: detected, version } = await readPluginVersion(pluginJsonPath);
  const stateDirWritable = stateDirExists
    ? await isReadableWritable(resolvedState.absolutePath)
    : false;

  if (!detected) {
    return {
      detected: false,
      status: "not_installed",
      plugin_version: null,
      state_dir_exists: stateDirExists,
      state_dir_writable: stateDirWritable,
      state_dir_override: resolvedState.isOverride,
      hooks_detected: false,
      hooks_signal: null,
      message:
        locale === "zh"
          ? "未检测到 agy-fast 插件（可选桥接未启用）。"
          : "agy-fast plugin not detected (optional bridge inactive).",
      recommendation: null,
    };
  }

  const hooks = await detectHooksSignal(pluginDir);
  const degradedReason: string[] = [];
  if (!hooks.detected) {
    degradedReason.push(
      locale === "zh"
        ? "hooks.json 未发现 pre-tool-use / polling-guard 钩子线索"
        : "hooks.json missing pre-tool-use / polling-guard signal",
    );
  }
  if (stateDirExists && !stateDirWritable) {
    degradedReason.push(
      locale === "zh"
        ? `${resolvedState.label} 不可读写`
        : `${resolvedState.label} is not read/writable`,
    );
  }

  const status: AgyFastBridgeStatus = degradedReason.length > 0 ? "degraded" : "ready";
  const versionSuffix = version ? ` v${version}` : "";
  const message =
    status === "ready"
      ? locale === "zh"
        ? `已检测到 agy-fast${versionSuffix}，桥接状态正常（${hooks.signal ?? "ok"}）。`
        : `agy-fast${versionSuffix} detected; bridge ready (${hooks.signal ?? "ok"}).`
      : locale === "zh"
        ? `已检测到 agy-fast${versionSuffix}，桥接降级：${degradedReason.join("；")}。`
        : `agy-fast${versionSuffix} detected; bridge degraded: ${degradedReason.join("; ")}.`;

  let recommendation: string | null = null;
  if (status === "degraded") {
    if (stateDirExists && !stateDirWritable) {
      recommendation =
        locale === "zh"
          ? `请检查目录权限，或通过 AGY_FAST_STATE_DIR 指定可读写目录。`
          : `Check directory permissions or set AGY_FAST_STATE_DIR to a writable directory.`;
    } else {
      recommendation =
        locale === "zh"
          ? "请确认 agy-fast 插件已启用 PreToolUse / polling-guard 钩子。"
          : "Verify that agy-fast enables its PreToolUse / polling-guard hook.";
    }
  } else if (resolvedState.isOverride) {
    recommendation =
      locale === "zh"
        ? `当前使用 ${resolvedState.label} 覆盖共享状态目录。`
        : `Shared state directory is overridden via ${resolvedState.label}.`;
  }

  return {
    detected: true,
    status,
    plugin_version: version,
    state_dir_exists: stateDirExists,
    state_dir_writable: stateDirWritable,
    state_dir_override: resolvedState.isOverride,
    hooks_detected: hooks.detected,
    hooks_signal: hooks.signal,
    message,
    recommendation,
  };
}

/**
 * Pure read-only collector for offline anomaly markers (`*.anomaly.json`)
 * and optional `agy-fast` bridge readiness inspection.
 */
export async function collectAnomalySummary(
  options?: AnomalySummaryOptions,
): Promise<AnomalySummaryReport> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const nowMs = options?.nowMs ?? Date.now();
  const locale: SupportedLocale = options?.locale ?? "en";

  const resolvedState = resolveStateDirWithLabel(options?.stateDir, env);
  const stateDirExists = await isDirectory(resolvedState.absolutePath);

  const byKind: Record<AnomalyKind, AnomalyKindSummary> = {
    ttft_spike: createEmptyKindSummary("ttft_spike"),
    cache_collapse: createEmptyKindSummary("cache_collapse"),
    rate_limit_429: createEmptyKindSummary("rate_limit_429"),
  };

  let totalMarkers = 0;
  let activeCount = 0;
  let expiredCount = 0;
  let skippedInvalid = 0;
  let latestDetectedAt: number | null = null;

  if (stateDirExists) {
    let entries: string[] = [];
    try {
      entries = await readdir(resolvedState.absolutePath);
    } catch {
      entries = [];
    }
    const markerFiles = entries.filter((name) => name.endsWith(".anomaly.json"));
    for (const fileName of markerFiles) {
      let raw: string;
      try {
        raw = await readFile(path.join(resolvedState.absolutePath, fileName), "utf8");
      } catch {
        skippedInvalid += 1;
        continue;
      }
      const marker = parseAnomalyMarker(raw);
      if (!marker) {
        skippedInvalid += 1;
        continue;
      }
      const isActive = marker.expires_at > nowMs;
      totalMarkers += 1;
      if (isActive) {
        activeCount += 1;
      } else {
        expiredCount += 1;
      }
      if (latestDetectedAt === null || marker.detected_at > latestDetectedAt) {
        latestDetectedAt = marker.detected_at;
      }

      const bucket = byKind[marker.kind];
      bucket.total += 1;
      if (isActive) {
        bucket.active += 1;
      } else {
        bucket.expired += 1;
      }
      if (marker.consecutive > bucket.max_consecutive) {
        bucket.max_consecutive = marker.consecutive;
      }
      if (
        marker.ttft_ms !== undefined &&
        (bucket.max_ttft_ms === null || marker.ttft_ms > bucket.max_ttft_ms)
      ) {
        bucket.max_ttft_ms = marker.ttft_ms;
      }
      if (
        marker.cache_hit_pct !== undefined &&
        (bucket.min_cache_hit_pct === null ||
          marker.cache_hit_pct < bucket.min_cache_hit_pct)
      ) {
        bucket.min_cache_hit_pct = marker.cache_hit_pct;
      }
      if (
        bucket.latest_detected_at === null ||
        marker.detected_at > bucket.latest_detected_at
      ) {
        bucket.latest_detected_at = marker.detected_at;
      }
    }
  }

  const agyFastBridge = await probeAgyFastBridge(
    resolvedState,
    stateDirExists,
    homeDir,
    env,
    locale,
  );

  return {
    generated_at: new Date(nowMs).toISOString(),
    state_dir_label: resolvedState.label,
    state_dir_override: resolvedState.isOverride,
    state_dir_exists: stateDirExists,
    total_markers: totalMarkers,
    active_count: activeCount,
    expired_count: expiredCount,
    skipped_invalid: skippedInvalid,
    by_kind: byKind,
    latest_detected_at: latestDetectedAt,
    agy_fast_bridge: agyFastBridge,
  };
}

function formatKindMetrics(bucket: AnomalyKindSummary, locale: SupportedLocale): string {
  const details: string[] = [];
  if (bucket.max_consecutive > 0) {
    details.push(
      locale === "zh"
        ? `最大连续 ${bucket.max_consecutive}`
        : `max streak ${bucket.max_consecutive}`,
    );
  }
  if (bucket.max_ttft_ms !== null) {
    details.push(`max TTFT ${(bucket.max_ttft_ms / 1000).toFixed(1)}s`);
  }
  if (bucket.min_cache_hit_pct !== null) {
    details.push(`min cache ${bucket.min_cache_hit_pct}%`);
  }
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return locale === "zh"
    ? `  - ${bucket.kind}: 总计 ${bucket.total}（活跃 ${bucket.active} / 过期 ${bucket.expired}）${suffix}`
    : `  - ${bucket.kind}: total ${bucket.total} (active ${bucket.active} / expired ${bucket.expired})${suffix}`;
}

export function formatAnomalySummaryLines(
  summary: AnomalySummaryReport,
  locale: SupportedLocale = "en",
): string[] {
  const skippedNote =
    summary.skipped_invalid > 0
      ? locale === "zh"
        ? `，跳过损坏 ${summary.skipped_invalid}`
        : `, skipped invalid ${summary.skipped_invalid}`
      : "";
  const lines: string[] = [
    locale === "zh"
      ? `--- Anomaly 离线汇总 (${summary.state_dir_label}) ---`
      : `--- Anomaly Summary (${summary.state_dir_label}) ---`,
    locale === "zh"
      ? `  标记统计: 总计 ${summary.total_markers}（活跃 ${summary.active_count} / 过期 ${summary.expired_count}${skippedNote}）`
      : `  Markers: total ${summary.total_markers} (active ${summary.active_count} / expired ${summary.expired_count}${skippedNote})`,
  ];

  for (const kind of ANOMALY_KINDS) {
    const bucket = summary.by_kind[kind];
    if (bucket.total > 0) {
      lines.push(formatKindMetrics(bucket, locale));
    }
  }

  if (summary.agy_fast_bridge.detected) {
    const bridge = summary.agy_fast_bridge;
    lines.push(
      locale === "zh"
        ? `  agy-fast 桥接 [${bridge.status}]: ${bridge.message}`
        : `  agy-fast bridge [${bridge.status}]: ${bridge.message}`,
    );
    if (bridge.recommendation) {
      lines.push(
        locale === "zh"
          ? `  建议: ${bridge.recommendation}`
          : `  Note: ${bridge.recommendation}`,
      );
    }
  }

  return lines;
}
