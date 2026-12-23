import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isAgycraftHookRecordCommand,
  runHookStatus,
} from "../cli/hook-manage.js";
import { runTelemetryStatus } from "../cli/telemetry-manage.js";
import {
  dedupeGeminiOtelEntries,
  extractOtelTimestamp,
  parseJsonObjects,
} from "../collectors/gemini-otel.js";
import { getDefaultGeminiTelemetryPath, getUsageLogPath } from "../paths.js";
import type { DoctorCheckItem } from "../cli/doctor.js";

export type AgyHookHealthStatus =
  | "healthy"
  | "missing_hook"
  | "no_records"
  | "missing_token_fields";

export type GeminiOtelHealthStatus =
  | "healthy"
  | "not_configured"
  | "inactive"
  | "unsafe"
  | "no_records"
  | "error";

export interface AgyHookHealthReport {
  status: AgyHookHealthStatus;
  agy_hook_enabled: boolean;
  gemini_hook_enabled: boolean;
  hook_paths: string[];
  usage_log_path: string;
  usage_log_exists: boolean;
  total_records: number;
  recent_records_24h: number;
  recent_with_tokens_24h: number;
  recent_with_model_24h: number;
  latest_ts: string | null;
}

export interface GeminiOtelHealthReport {
  status: GeminiOtelHealthStatus;
  settings_path: string;
  enabled: boolean;
  safe: boolean;
  log_prompts_safe: boolean;
  outfile: string;
  outfile_exists: boolean;
  total_records: number;
  recent_records_24h: number;
  recent_with_tokens_24h: number;
  latest_ts: string | null;
  error?: string;
}

export interface TelemetryHealthReport {
  agy_hook: AgyHookHealthReport;
  gemini_otel: GeminiOtelHealthReport;
  checks: DoctorCheckItem[];
}

export interface InspectTelemetryHealthOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  usageLogPath?: string;
  geminiOtelPath?: string;
  nowMs?: number;
  lang?: "en" | "zh";
}

interface JsonlTokenStats {
  exists: boolean;
  totalRecords: number;
  recentRecords24h: number;
  recentWithTokens24h: number;
  recentWithModel24h: number;
  latestTs: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TAIL_BYTES = 2 * 1024 * 1024;

function toFiniteNonNeg(val: unknown): number {
  if (val === null || val === undefined || val === "") {
    return 0;
  }
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function redactHomePath(rawPath: string, home: string): string {
  if (!rawPath) {
    return rawPath;
  }
  const normalizedHome = home.replace(/\/+$/, "");
  if (normalizedHome && rawPath === normalizedHome) {
    return "~";
  }
  if (normalizedHome && rawPath.startsWith(`${normalizedHome}/`)) {
    return `~${rawPath.slice(normalizedHome.length)}`;
  }
  return rawPath;
}

function resolveUsageLogPathForOptions(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  usageLogPath?: string;
}): string {
  if (options.usageLogPath) {
    return options.usageLogPath;
  }
  if (options.env?.AGYCRAFT_CONFIG_DIR?.trim()) {
    return join(options.env.AGYCRAFT_CONFIG_DIR.trim(), "usage.jsonl");
  }
  if (options.homeDir) {
    const xdg = options.env?.XDG_CONFIG_HOME?.trim();
    const base = xdg ? join(xdg, "agycraft") : join(options.homeDir, ".config", "agycraft");
    return join(base, "usage.jsonl");
  }
  return getUsageLogPath();
}

function resolveDefaultOtelPathForOptions(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  geminiOtelPath?: string;
}): string {
  if (options.geminiOtelPath) {
    return options.geminiOtelPath;
  }
  if (options.env?.AGYCRAFT_GEMINI_OTEL_PATH?.trim()) {
    return options.env.AGYCRAFT_GEMINI_OTEL_PATH.trim();
  }
  if (options.homeDir) {
    return join(options.homeDir, ".gemini", "telemetry_stats.jsonl");
  }
  return getDefaultGeminiTelemetryPath();
}

async function scanJsonlTokenStats(
  filePath: string,
  mode: "usage" | "otel",
  nowMs: number,
): Promise<JsonlTokenStats> {
  let raw: string;
  try {
    const buf = await readFile(filePath);
    raw =
      buf.byteLength > MAX_TAIL_BYTES
        ? buf.subarray(buf.byteLength - MAX_TAIL_BYTES).toString("utf8")
        : buf.toString("utf8");
  } catch {
    return {
      exists: false,
      totalRecords: 0,
      recentRecords24h: 0,
      recentWithTokens24h: 0,
      recentWithModel24h: 0,
      latestTs: null,
    };
  }

  const parsedEntries = parseJsonObjects(raw);
  const entries = mode === "otel" ? dedupeGeminiOtelEntries(parsedEntries) : parsedEntries;
  const cutoffMs = nowMs - DAY_MS;

  let totalRecords = 0;
  let recentRecords24h = 0;
  let recentWithTokens24h = 0;
  let recentWithModel24h = 0;
  let latestMs = -1;
  let latestTs: string | null = null;

  for (const entry of entries) {
    totalRecords += 1;
    const attrs =
      entry["attributes"] &&
      typeof entry["attributes"] === "object" &&
      !Array.isArray(entry["attributes"])
        ? (entry["attributes"] as Record<string, unknown>)
        : {};
    const rawTs =
      mode === "otel"
        ? extractOtelTimestamp(entry, attrs)
        : (entry["ts"] ?? entry["timestamp"] ?? entry["startTime"]);
    const parsedMs = typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
    if (Number.isFinite(parsedMs) && parsedMs > latestMs) {
      latestMs = parsedMs;
      latestTs = typeof rawTs === "string" ? rawTs : new Date(parsedMs).toISOString();
    }

    // If timestamp is missing, treat as unknown age (still counted in totalRecords)
    const isRecent = Number.isFinite(parsedMs) ? parsedMs >= cutoffMs : false;
    if (!isRecent) {
      continue;
    }

    recentRecords24h += 1;
    if (mode === "usage") {
      const tokens =
        toFiniteNonNeg(entry["input_tokens"]) +
        toFiniteNonNeg(entry["cache_read_tokens"]) +
        toFiniteNonNeg(entry["output_tokens"]);
      if (tokens > 0) {
        recentWithTokens24h += 1;
      }
      const model = typeof entry["model"] === "string" ? entry["model"].trim() : "";
      if (model && model.toLowerCase() !== "unknown") {
        recentWithModel24h += 1;
      }
    } else {
      const attrs =
        entry["attributes"] &&
        typeof entry["attributes"] === "object" &&
        !Array.isArray(entry["attributes"])
          ? (entry["attributes"] as Record<string, unknown>)
          : {};
      const tokens =
        toFiniteNonNeg(attrs["gen_ai.usage.input_tokens"]) +
        toFiniteNonNeg(attrs["input_token_count"]) +
        toFiniteNonNeg(attrs["prompt_tokens"]) +
        toFiniteNonNeg(entry["input_tokens"]) +
        toFiniteNonNeg(entry["prompt_tokens"]) +
        toFiniteNonNeg(attrs["gen_ai.usage.cache_read_input_tokens"]) +
        toFiniteNonNeg(attrs["cache_read_tokens"]) +
        toFiniteNonNeg(entry["cache_read_tokens"]) +
        toFiniteNonNeg(attrs["gen_ai.usage.output_tokens"]) +
        toFiniteNonNeg(attrs["output_token_count"]) +
        toFiniteNonNeg(attrs["completion_tokens"]) +
        toFiniteNonNeg(entry["output_tokens"]) +
        toFiniteNonNeg(entry["completion_tokens"]);
      if (tokens > 0) {
        recentWithTokens24h += 1;
      }
      const modelCandidate =
        attrs["gen_ai.request.model"] ??
        attrs["gen_ai.response.model"] ??
        attrs["model"] ??
        entry["model"];
      const model = typeof modelCandidate === "string" ? modelCandidate.trim() : "";
      if (model && model.toLowerCase() !== "unknown") {
        recentWithModel24h += 1;
      }
    }
  }

  return {
    exists: true,
    totalRecords,
    recentRecords24h,
    recentWithTokens24h,
    recentWithModel24h,
    latestTs,
  };
}

async function detectNamedAgyRecordHook(home: string): Promise<{
  enabled: boolean;
  path: string | null;
}> {
  const candidates = [join(home, ".gemini", "config", "hooks.json")];
  for (const filePath of candidates) {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const root = parsed as Record<string, unknown>;
      for (const value of Object.values(root)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          continue;
        }
        const group = value as Record<string, unknown>;
        const postInv = group["PostInvocation"];
        if (!Array.isArray(postInv)) {
          continue;
        }
        for (const item of postInv) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          if (isAgycraftHookRecordCommand(rec["command"])) {
            return { enabled: true, path: filePath };
          }
          const innerHooks = rec["hooks"];
          if (Array.isArray(innerHooks)) {
            for (const h of innerHooks) {
              if (
                h &&
                typeof h === "object" &&
                !Array.isArray(h) &&
                isAgycraftHookRecordCommand((h as Record<string, unknown>)["command"])
              ) {
                return { enabled: true, path: filePath };
              }
            }
          }
        }
      }
    } catch {
      // Ignore missing or unreadable hooks.json
    }
  }
  return { enabled: false, path: null };
}

/**
 * 100% local, read-only health check for AGY usage hook reporting and
 * Gemini CLI OpenTelemetry collection configuration.
 * Never reads prompt/completion content or secret values.
 */
export async function inspectTelemetryHealth(
  options: InspectTelemetryHealthOptions = {},
): Promise<TelemetryHealthReport> {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const isZh = options.lang === "zh";

  const usageLogPath = resolveUsageLogPathForOptions({
    homeDir: home,
    env,
    usageLogPath: options.usageLogPath,
  });
  const defaultOtelPath = resolveDefaultOtelPathForOptions({
    homeDir: home,
    env,
    geminiOtelPath: options.geminiOtelPath,
  });

  const [hookStatus, namedAgyHook, otelStatus, usageStats] = await Promise.all([
    runHookStatus({ kind: "record", target: "both", homeDir: home }),
    detectNamedAgyRecordHook(home),
    runTelemetryStatus({ homeDir: home }),
    scanJsonlTokenStats(usageLogPath, "usage", nowMs),
  ]);

  const agyTarget = hookStatus.targets.find((t) => t.target === "agy");
  const geminiTarget = hookStatus.targets.find((t) => t.target === "gemini");
  const agyHookEnabled = Boolean(agyTarget?.enabled) || namedAgyHook.enabled;
  const geminiHookEnabled = Boolean(geminiTarget?.enabled);
  const hookPaths = [
    ...hookStatus.targets.filter((t) => t.enabled).map((t) => t.path),
    ...(namedAgyHook.enabled && namedAgyHook.path ? [namedAgyHook.path] : []),
  ];
  const uniqueHookPaths = [...new Set(hookPaths)].map((p) => redactHomePath(p, home));
  const redactedUsageLogPath = redactHomePath(usageLogPath, home);

  let agyHealthStatus: AgyHookHealthStatus;
  if (usageStats.recentRecords24h > 0 && usageStats.recentWithTokens24h === 0) {
    agyHealthStatus = "missing_token_fields";
  } else if (!agyHookEnabled && !geminiHookEnabled) {
    agyHealthStatus = "missing_hook";
  } else if (!usageStats.exists || usageStats.totalRecords === 0) {
    agyHealthStatus = "no_records";
  } else {
    agyHealthStatus = "healthy";
  }

  const agyHook: AgyHookHealthReport = {
    status: agyHealthStatus,
    agy_hook_enabled: agyHookEnabled,
    gemini_hook_enabled: geminiHookEnabled,
    hook_paths: uniqueHookPaths,
    usage_log_path: redactedUsageLogPath,
    usage_log_exists: usageStats.exists,
    total_records: usageStats.totalRecords,
    recent_records_24h: usageStats.recentRecords24h,
    recent_with_tokens_24h: usageStats.recentWithTokens24h,
    recent_with_model_24h: usageStats.recentWithModel24h,
    latest_ts: usageStats.latestTs,
  };

  const otelOutfile = options.geminiOtelPath ?? otelStatus.outfile ?? defaultOtelPath;
  const otelStats = await scanJsonlTokenStats(otelOutfile, "otel", nowMs);
  const redactedSettingsPath = redactHomePath(otelStatus.path, home);
  const redactedOtelOutfile = redactHomePath(otelOutfile, home);

  let otelHealthStatus: GeminiOtelHealthStatus;
  if (otelStatus.status === "error") {
    otelHealthStatus = "error";
  } else if (otelStatus.status === "not_found" || otelStatus.telemetry === null) {
    otelHealthStatus = "not_configured";
  } else if (!otelStatus.enabled) {
    otelHealthStatus = "inactive";
  } else if (!otelStatus.safe) {
    otelHealthStatus = "unsafe";
  } else if (!otelStats.exists || otelStats.totalRecords === 0) {
    otelHealthStatus = "no_records";
  } else {
    otelHealthStatus = "healthy";
  }

  const geminiOtel: GeminiOtelHealthReport = {
    status: otelHealthStatus,
    settings_path: redactedSettingsPath,
    enabled: otelStatus.enabled,
    safe: otelStatus.safe,
    log_prompts_safe: otelStatus.log_prompts_safe,
    outfile: redactedOtelOutfile,
    outfile_exists: otelStats.exists,
    total_records: otelStats.totalRecords,
    recent_records_24h: otelStats.recentRecords24h,
    recent_with_tokens_24h: otelStats.recentWithTokens24h,
    latest_ts: otelStats.latestTs,
    ...(otelStatus.error ? { error: otelStatus.error } : {}),
  };

  const checks: DoctorCheckItem[] = [];

  if (agyHook.status === "healthy") {
    checks.push({
      id: "telemetry_agy_hook",
      category: "cost_usage",
      severity: "ok",
      title: isZh
        ? "AGY usage hook 上报正常（含 token 与 model 字段）"
        : "AGY usage hook reporting healthy (token & model fields present)",
      detail: isZh
        ? `近 24h 记录 ${agyHook.recent_records_24h} 条（含 token: ${agyHook.recent_with_tokens_24h}, 含 model: ${agyHook.recent_with_model_24h}），文件: ${agyHook.usage_log_path}`
        : `24h records: ${agyHook.recent_records_24h} (with tokens: ${agyHook.recent_with_tokens_24h}, with model: ${agyHook.recent_with_model_24h}), log: ${agyHook.usage_log_path}`,
    });
  } else if (agyHook.status === "missing_token_fields") {
    checks.push({
      id: "telemetry_agy_hook",
      category: "cost_usage",
      severity: "warn",
      title: isZh
        ? "AGY usage hook 已启用，但近 24h 上报缺少 token/model 字段"
        : "AGY usage hook enabled, but 24h records lack token/model fields",
      detail: isZh
        ? `近 24h 记录 ${agyHook.recent_records_24h} 条，含 token: 0，含 model: ${agyHook.recent_with_model_24h}。这会导致 summary 与节省建议退化为 hook_events_without_tokens，无法做按模型/会话类型归因。`
        : `24h records: ${agyHook.recent_records_24h}, with tokens: 0, with model: ${agyHook.recent_with_model_24h}. Summary and saving diagnostics degrade to hook_events_without_tokens.`,
      fix_hint: isZh
        ? "精确分日/分时统计请使用 analyze_token_usage(granularity='daily'|'hourly')；如需单模型精确归因，请启用 Gemini CLI OTel（agycraft-mcp telemetry enable）或确认 hook 上游事件携带 token/model 字段。"
        : "Use analyze_token_usage(granularity='daily'|'hourly') for rollup metrics; enable Gemini CLI OTel (`agycraft-mcp telemetry enable`) for exact per-model attribution.",
    });
  } else if (agyHook.status === "no_records") {
    checks.push({
      id: "telemetry_agy_hook",
      category: "cost_usage",
      severity: "info",
      title: isZh
        ? "AGY usage hook 已配置，但尚无本地上报记录"
        : "AGY usage hook configured, but no local records yet",
      detail: isZh
        ? `已挂载: ${agyHook.hook_paths.join(", ")}；日志文件: ${agyHook.usage_log_path}`
        : `Configured in: ${agyHook.hook_paths.join(", ")}; log: ${agyHook.usage_log_path}`,
    });
  } else {
    checks.push({
      id: "telemetry_agy_hook",
      category: "cost_usage",
      severity: "info",
      title: isZh
        ? "未检测到 AGY usage hook（record）上报配置"
        : "AGY usage hook (record) is not configured",
      detail: isZh
        ? "未在 ~/.gemini/config/hooks.json 或 ~/.gemini/settings.json 中发现 agycraft-mcp record hook。"
        : "No agycraft-mcp record hook found in ~/.gemini/config/hooks.json or ~/.gemini/settings.json.",
      fix_hint: "Run `agycraft-mcp hook enable --kind record --target both`.",
    });
  }

  if (geminiOtel.status === "healthy") {
    checks.push({
      id: "telemetry_gemini_otel",
      category: "cost_usage",
      severity: "ok",
      title: isZh
        ? "Gemini CLI OTel 本地采集正常"
        : "Gemini CLI OTel local collection healthy",
      detail: isZh
        ? `已启用且安全（logPrompts=false），近 24h 记录 ${geminiOtel.recent_records_24h} 条（含 token: ${geminiOtel.recent_with_tokens_24h}），文件: ${geminiOtel.outfile}`
        : `Enabled and safe (logPrompts=false), 24h records: ${geminiOtel.recent_records_24h} (with tokens: ${geminiOtel.recent_with_tokens_24h}), outfile: ${geminiOtel.outfile}`,
    });
  } else if (geminiOtel.status === "unsafe") {
    checks.push({
      id: "telemetry_gemini_otel",
      category: "safety_guardrail",
      severity: "warn",
      title: isZh
        ? "Gemini CLI OTel 配置存在隐私风险（logPrompts 未关闭或非纯本地）"
        : "Gemini CLI OTel config is unsafe (logPrompts not false or non-local target)",
      detail: isZh
        ? `配置文件: ${geminiOtel.settings_path}（enabled=${String(geminiOtel.enabled)}, logPrompts_safe=${String(geminiOtel.log_prompts_safe)}）。`
        : `Settings: ${geminiOtel.settings_path} (enabled=${String(geminiOtel.enabled)}, logPrompts_safe=${String(geminiOtel.log_prompts_safe)}).`,
      fix_hint: "Run `agycraft-mcp telemetry enable` to enforce safe local-only config (`logPrompts: false`, `target: \"local\"`, empty `otlpEndpoint`).",
    });
  } else if (geminiOtel.status === "error") {
    checks.push({
      id: "telemetry_gemini_otel",
      category: "cost_usage",
      severity: "error",
      title: isZh
        ? "Gemini CLI OTel 配置解析失败"
        : "Gemini CLI OTel config error",
      detail: geminiOtel.error ?? geminiOtel.settings_path,
      fix_hint: isZh
        ? `请检查 ${geminiOtel.settings_path} 的 telemetry JSON 字段格式。`
        : `Check the telemetry JSON object in ${geminiOtel.settings_path}.`,
    });
  } else if (geminiOtel.status === "no_records") {
    checks.push({
      id: "telemetry_gemini_otel",
      category: "cost_usage",
      severity: "info",
      title: isZh
        ? "Gemini CLI OTel 已安全启用，但尚无采集数据"
        : "Gemini CLI OTel enabled safely, but no records yet",
      detail: isZh
        ? `配置文件: ${geminiOtel.settings_path}；输出文件: ${geminiOtel.outfile}`
        : `Settings: ${geminiOtel.settings_path}; outfile: ${geminiOtel.outfile}`,
    });
  } else {
    checks.push({
      id: "telemetry_gemini_otel",
      category: "cost_usage",
      severity: "info",
      title: isZh
        ? "Gemini CLI OTel 本地采集未启用"
        : "Gemini CLI OTel local collection is not enabled",
      detail: isZh
        ? `配置文件: ${geminiOtel.settings_path}（status=${geminiOtel.status}）。启用后可采集精确的模型分层 token 日志。`
        : `Settings: ${geminiOtel.settings_path} (status=${geminiOtel.status}). Enable for exact per-model token logs.`,
      fix_hint: "Run `agycraft-mcp telemetry enable`.",
    });
  }

  return {
    agy_hook: agyHook,
    gemini_otel: geminiOtel,
    checks,
  };
}
