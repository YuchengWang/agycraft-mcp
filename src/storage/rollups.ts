import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  estimateTokenCosts,
  findModelEntry,
  isZeroTokenUnknownLifecycleEvent,
  normalizeModelId,
  WINDOW_MS,
  type UsageWindow,
} from "../analyzers/token-window.js";
import {
  listClaudeCodeFiles,
  parseClaudeCodeLines,
} from "../collectors/claude-code.js";
import {
  listCodexFiles,
  parseCodexLines,
} from "../collectors/codex.js";
import {
  collectCliLogSignals,
  resolveAuthModeFromCliLogs,
} from "../collectors/cli-log.js";
import {
  dedupeGeminiOtelEntries,
  parseGeminiOtelEntry,
  parseJsonObjectsWithOffset,
} from "../collectors/gemini-otel.js";
import {
  getAgyBrainDir,
  getAgyHistoryPath,
  getDefaultGeminiTelemetryPath,
  getPackageVersion,
  getRollupsDir,
  getSaltFilePath,
  getUsageLogPath,
} from "../paths.js";
import {
  getOrCreateLocalSalt,
  hashSessionId,
  sanitizeUsagePayload,
  type UsageRecord,
} from "../privacy.js";
import {
  buildConversationProjectIndex,
  extractStructuralTimestampMs,
  extractTranscriptExplicitModel,
  isPlaceholderOrUnknownModel,
} from "../collectors/transcript-meta.js";
import type {
  AuthMode,
  ModelEntry,
  ModelsSnapshot,
  NormalizationRules,
} from "../types.js";

export type TimeSeriesGranularity = "hourly" | "daily" | "weekly" | "monthly";

export interface RollupCounters {
  requests: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  total_tokens: number;
  error_count: number;
  rate_limit_429_count: number;
  below_kv_cache_threshold_requests: number;
  estimated_total_usd: number;
  estimated_cache_savings_usd: number;
}

export interface RollupBucketEntry extends RollupCounters {
  product: UsageRecord["product"];
  project_hash: string | null;
  auth_mode: AuthMode;
  model?: string;
  estimated_requests?: number;
  session_hashes: string[];
}

export interface HourlyRollupFile {
  v: number;
  month: string;
  updated_at: string;
  buckets: Record<string, RollupBucketEntry[]>;
}

export interface SourceWatermark {
  mtime_ms: number;
  byte_offset: number;
  last_step_index?: number;
  last_ts_count?: number;
  last_model?: string;
  updated_at: string;
}

export interface WatermarksFile {
  v: number;
  fingerprint?: string;
  pkg_version?: string;
  models_fingerprint?: string;
  salt_fingerprint?: string;
  sources: Record<string, SourceWatermark>;
}

export interface TimeSeriesBucket extends RollupCounters {
  bucket: string;
  session_count: number;
  cache_hit_rate_pct: number;
}

export interface TimeSeriesMeta {
  granularity: TimeSeriesGranularity;
  timezone: string;
  total_buckets: number;
  returned_buckets: number;
  max_buckets: number;
  truncated: boolean;
  source: "rollups" | "memory_fallback";
}

export interface QueryRollupsOptions {
  rollupsDir?: string;
  usageLogPath?: string;
  geminiOtelPath?: string;
  brainDir?: string | null;
  historyPath?: string | null;
  claudeDir?: string | null;
  codexDir?: string | null;
  saltPath?: string;
  salt?: string;
  models?: ModelEntry[];
  normalizationRules?: NormalizationRules;
  pkgVersion?: string;
  window: UsageWindow;
  granularity: TimeSeriesGranularity;
  product?: "agy" | "gemini-cli" | "claude-code" | "codex" | "all";
  scope?: "global" | "project";
  projectHash?: string;
  authMode?: AuthMode | "all";
  timezone?: string;
  maxBuckets?: number;
  nowMs?: number;
  readonly?: boolean;
  lockTimeoutMs?: number;
  coldBrainDays?: number;
  transcriptAuthMode?: AuthMode;
  cliLogDir?: string | null;
  hasMixedAuth?: boolean;
}

export interface RollupQueryResult {
  time_series: TimeSeriesBucket[];
  time_series_meta: TimeSeriesMeta;
  summary_totals: RollupCounters & {
    session_count: number;
    cache_hit_rate_pct: number;
    unattributed_sessions_excluded: number;
  };
  cost_breakdown?: RollupWindowCostSummary;
}

const STALE_LOCK_MS = 10_000;
const DEFAULT_COLD_BRAIN_DAYS = 30;

function computeSaltFingerprint(salt: string): string {
  return createHash("sha256").update(salt).digest("hex").slice(0, 12);
}

export function computeModelsFingerprint(
  input:
    | {
        models?: ModelEntry[];
        normalization_rules?: NormalizationRules;
      }
    | ModelsSnapshot,
): string {
  const models = Array.isArray(input.models) ? input.models : [];
  const payload = {
    normalization_rules: input.normalization_rules ?? null,
    models: models
      .map((m) => ({
        id: m.id,
        api_model_id: m.api_model_id,
        aliases: m.aliases ?? [],
        lifecycle: m.lifecycle,
        pricing: m.pricing,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
}

async function cleanupRollupsDirKeepLock(rollupsDir: string): Promise<void> {
  try {
    const entries = await readdir(rollupsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".rollup.lock") {
        continue;
      }
      await rm(join(rollupsDir, entry.name), { recursive: true, force: true });
    }
  } catch {
    // Directory may not exist yet
  }
}

export function isReadonlyEnv(explicit?: boolean): boolean {
  if (explicit === true) {
    return true;
  }
  const envVal = process.env.AGYCRAFT_READONLY?.trim().toLowerCase();
  return envVal === "1" || envVal === "true";
}

function resolveMultiplatformDir(
  explicit: string | null | undefined,
  envKey: string,
  hasSandboxOverrides: boolean,
): string | null | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  const envVal = process.env[envKey]?.trim();
  if (envVal) {
    const lower = envVal.toLowerCase();
    if (lower === "none" || lower === "off" || lower === "false") {
      return null;
    }
    return envVal;
  }
  if (process.env.AGYCRAFT_CONFIG_DIR?.trim() || hasSandboxOverrides) {
    return null;
  }
  return undefined;
}

function emptyCounters(): RollupCounters {
  return {
    requests: 0,
    uncached_input_tokens: 0,
    cache_read_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    total_tokens: 0,
    error_count: 0,
    rate_limit_429_count: 0,
    below_kv_cache_threshold_requests: 0,
    estimated_total_usd: 0,
    estimated_cache_savings_usd: 0,
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function normalizeTimezone(tz?: string): string {
  if (!tz || tz.trim().length === 0) {
    return "UTC";
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return "UTC";
  }
}

function getDatePartsInTz(
  ms: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number } {
  if (timeZone === "UTC") {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
    };
  }
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== "literal") {
      map[p.type] = Number(p.value);
    }
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: (map.hour ?? 0) === 24 ? 0 : (map.hour ?? 0),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function getIsoWeekKey(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${pad2(weekNo)}`;
}

export function formatBucketKey(
  ms: number,
  granularity: TimeSeriesGranularity,
  timeZone = "UTC",
): string {
  const p = getDatePartsInTz(ms, timeZone);
  if (granularity === "hourly") {
    const suffix = timeZone === "UTC" ? "Z" : "";
    return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:00:00${suffix}`;
  }
  if (granularity === "daily") {
    return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
  }
  if (granularity === "weekly") {
    return getIsoWeekKey(p.year, p.month, p.day);
  }
  return `${p.year}-${pad2(p.month)}`;
}

function getUtcHourKey(ms: number): string {
  return formatBucketKey(ms, "hourly", "UTC");
}

function getUtcMonthKey(ms: number): string {
  return formatBucketKey(ms, "monthly", "UTC");
}

async function atomicWriteJson(targetPath: string, data: unknown): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(tmpPath, targetPath);
}

type ReadJsonResult<T> =
  | { status: "ok"; data: T }
  | { status: "missing" }
  | { status: "corrupt" };

async function safeReadJson<T>(filePath: string): Promise<ReadJsonResult<T>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "corrupt" };
  }
  try {
    const parsed = JSON.parse(raw) as T;
    if (!parsed || typeof parsed !== "object") {
      return { status: "corrupt" };
    }
    return { status: "ok", data: parsed };
  } catch {
    return { status: "corrupt" };
  }
}

async function acquireRollupLock(
  rollupsDir: string,
  timeoutMs = 150,
): Promise<string | null> {
  await mkdir(rollupsDir, { recursive: true });
  const lockPath = join(rollupsDir, ".rollup.lock");
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      await fh.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      await fh.close();
      return lockPath;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        return null;
      }
      // Check stale lock (> 10s)
      try {
        const st = await stat(lockPath);
        let lockTs = st.mtimeMs;
        try {
          const raw = await readFile(lockPath, "utf8");
          const parsed = JSON.parse(raw) as { ts?: number };
          if (typeof parsed.ts === "number") {
            lockTs = parsed.ts;
          }
        } catch {
          // ignore corrupt lock content, rely on mtime
        }
        if (Date.now() - lockTs > STALE_LOCK_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // Lock disappeared concurrently
        continue;
      }

      if (Date.now() >= deadline) {
        return null;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

async function releaseLock(lockPath: string | null): Promise<void> {
  if (!lockPath) {
    return;
  }
  await unlink(lockPath).catch(() => {});
}

interface IncrementalLinesResult {
  lines: string[];
  newOffset: number;
  mtimeMs: number;
  resetRequired: boolean;
}

async function readFileIncrementalLines(
  filePath: string,
  watermark?: SourceWatermark,
): Promise<IncrementalLinesResult | null> {
  let st;
  try {
    st = await stat(filePath);
  } catch {
    return null;
  }

  if (watermark && st.size === watermark.byte_offset && st.mtimeMs === watermark.mtime_ms) {
    return { lines: [], newOffset: watermark.byte_offset, mtimeMs: st.mtimeMs, resetRequired: false };
  }

  const startOffset =
    watermark && st.size >= watermark.byte_offset ? watermark.byte_offset : 0;
  const resetRequired = Boolean(watermark && st.size < watermark.byte_offset);
  const bytesToRead = st.size - startOffset;

  if (bytesToRead <= 0) {
    return { lines: [], newOffset: st.size, mtimeMs: st.mtimeMs, resetRequired };
  }

  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, startOffset);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const lastNewline = text.lastIndexOf("\n");

    if (lastNewline === -1) {
      // Single line without trailing newline: consume only if valid JSON
      const trimmed = text.trim();
      if (!trimmed) {
        return { lines: [], newOffset: startOffset + bytesRead, mtimeMs: st.mtimeMs, resetRequired };
      }
      try {
        JSON.parse(trimmed);
        return { lines: [trimmed], newOffset: startOffset + bytesRead, mtimeMs: st.mtimeMs, resetRequired };
      } catch {
        return { lines: [], newOffset: startOffset, mtimeMs: st.mtimeMs, resetRequired };
      }
    }

    const trailing = text.slice(lastNewline + 1);
    const trailingTrimmed = trailing.trim();
    if (trailingTrimmed.length > 0) {
      try {
        JSON.parse(trailingTrimmed);
        return {
          lines: text.split("\n"),
          newOffset: startOffset + bytesRead,
          mtimeMs: st.mtimeMs,
          resetRequired,
        };
      } catch {
        // Incomplete trailing line: keep byte_offset at lastNewline + 1
        const consumedBytes = Buffer.byteLength(text.slice(0, lastNewline + 1), "utf8");
        return {
          lines: text.slice(0, lastNewline + 1).split("\n"),
          newOffset: startOffset + consumedBytes,
          mtimeMs: st.mtimeMs,
          resetRequired,
        };
      }
    }

    return {
      lines: text.split("\n"),
      newOffset: startOffset + bytesRead,
      mtimeMs: st.mtimeMs,
      resetRequired,
    };
  } finally {
    await fh.close();
  }
}

function mergeRecordIntoBucket(
  bucketsMap: Record<string, RollupBucketEntry[]>,
  bucketKey: string,
  record: UsageRecord,
  catalog: ModelEntry[],
  rules?: NormalizationRules,
): void {
  let entries = bucketsMap[bucketKey];
  if (!entries) {
    entries = [];
    bucketsMap[bucketKey] = entries;
  }
  const authMode = record.auth_mode ?? "unknown";
  const projectHash = record.project_hash ?? null;
  const modelKey = normalizeModelId(record.model || "unknown", catalog, rules);
  let target = entries.find(
    (e) =>
      e.product === record.product &&
      e.project_hash === projectHash &&
      e.auth_mode === authMode &&
      (e.model ?? "unknown") === modelKey,
  );
  if (!target) {
    target = {
      product: record.product,
      project_hash: projectHash,
      auth_mode: authMode,
      model: modelKey,
      session_hashes: [],
      ...emptyCounters(),
    };
    entries.push(target);
  }

  const uncached = record.input_tokens;
  const cacheRead = record.cache_read_tokens ?? 0;
  const thinking = record.thinking_tokens ?? 0;
  const reqInput = uncached + cacheRead;
  const reqTotal = reqInput + record.output_tokens;

  const {
    inputUsd: inUsd,
    cacheSavingsUsd,
    outputUsd: outUsd,
  } = estimateTokenCosts(
    {
      model: modelKey,
      uncachedInputTokens: uncached,
      cacheReadTokens: cacheRead,
      outputTokens: record.output_tokens,
    },
    catalog,
    rules,
  );

  const matchedEntry = findModelEntry(record.model, catalog, rules);
  const kvMinTokens = matchedEntry?.specs?.implicit_cache_min_tokens ?? 4096;
  const isColdBelowKv =
    kvMinTokens > 0 && reqInput > 0 && reqInput < kvMinTokens && cacheRead === 0;

  target.requests += 1;
  if (record.data_quality === "estimated_from_cli_log") {
    target.estimated_requests = (target.estimated_requests ?? 0) + 1;
  }
  target.uncached_input_tokens += uncached;
  target.cache_read_tokens += cacheRead;
  target.input_tokens += reqInput;
  target.output_tokens += record.output_tokens;
  target.thinking_tokens += thinking;
  target.total_tokens += reqTotal;
  if (record.error_code) {
    target.error_count += 1;
    if (
      record.error_code.includes("429") ||
      record.error_code.includes("RESOURCE_EXHAUSTED")
    ) {
      target.rate_limit_429_count += 1;
    }
  }
  if (isColdBelowKv) {
    target.below_kv_cache_threshold_requests += 1;
  }
  target.estimated_total_usd = round4(target.estimated_total_usd + inUsd + outUsd);
  target.estimated_cache_savings_usd = round4(
    target.estimated_cache_savings_usd + cacheSavingsUsd,
  );

  if (record.session_hash && !target.session_hashes.includes(record.session_hash)) {
    target.session_hashes.push(record.session_hash);
  }
}

function parseUsageLogLine(line: string, salt: string): UsageRecord | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return sanitizeUsagePayload(parsed, salt);
  } catch {
    return null;
  }
}

async function readOtelIncrementalObjects(
  filePath: string,
  watermark?: SourceWatermark,
): Promise<{
  objects: Record<string, unknown>[];
  newOffset: number;
  mtimeMs: number;
  resetRequired: boolean;
} | null> {
  let st;
  try {
    st = await stat(filePath);
  } catch {
    return null;
  }

  if (watermark && st.size === watermark.byte_offset && st.mtimeMs === watermark.mtime_ms) {
    return {
      objects: [],
      newOffset: watermark.byte_offset,
      mtimeMs: st.mtimeMs,
      resetRequired: false,
    };
  }

  const startOffset =
    watermark && st.size >= watermark.byte_offset ? watermark.byte_offset : 0;
  const resetRequired = Boolean(watermark && st.size < watermark.byte_offset);
  const bytesToRead = st.size - startOffset;

  if (bytesToRead <= 0) {
    return { objects: [], newOffset: st.size, mtimeMs: st.mtimeMs, resetRequired };
  }

  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, startOffset);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const parsed = parseJsonObjectsWithOffset(text);
    const consumedBytes = Buffer.byteLength(text.slice(0, parsed.consumedChars), "utf8");
    return {
      objects: parsed.objects,
      newOffset: startOffset + consumedBytes,
      mtimeMs: st.mtimeMs,
      resetRequired,
    };
  } finally {
    await fh.close();
  }
}

function parseOtelLine(line: string, salt: string): UsageRecord | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const entry = JSON.parse(trimmed) as Record<string, unknown>;
    const rawAttrs = entry["attributes"];
    const attrs =
      rawAttrs && typeof rawAttrs === "object" && !Array.isArray(rawAttrs)
        ? (rawAttrs as Record<string, unknown>)
        : {};
    const firstNum = (...cands: unknown[]): number => {
      for (const v of cands) {
        if (v === null || v === undefined || v === "") continue;
        const n = typeof v === "number" ? v : Number(v);
        if (Number.isFinite(n) && n >= 0) return Math.floor(n);
      }
      return 0;
    };
    const inputTokens = firstNum(
      attrs["gen_ai.usage.input_tokens"],
      attrs["input_token_count"],
      attrs["prompt_tokens"],
      entry["input_tokens"],
      entry["prompt_tokens"],
    );
    const cacheReadTokens = firstNum(
      attrs["gen_ai.usage.cache_read_input_tokens"],
      attrs["cache_read_tokens"],
      attrs["cached_content_token_count"],
      entry["cache_read_tokens"],
    );
    const outputTokens = firstNum(
      attrs["gen_ai.usage.output_tokens"],
      attrs["output_token_count"],
      attrs["completion_tokens"],
      entry["output_tokens"],
      entry["completion_tokens"],
    );
    const thinkingTokens = firstNum(
      attrs["gen_ai.usage.thinking_tokens"],
      attrs["thinking_tokens"],
      attrs["thoughts_token_count"],
      entry["thinking_tokens"],
    );
    const errorCode =
      attrs["error.type"] ??
      attrs["http.response.status_code"] ??
      entry["error_code"] ??
      null;
    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0 && !errorCode) {
      return null;
    }
    const rawSession = String(
      attrs["session.id"] ?? entry["session_id"] ?? "gemini-cli-session",
    );
    return sanitizeUsagePayload(
      {
        ts: entry["timestamp"] ?? entry["ts"] ?? entry["startTime"],
        provider: "google",
        product: "gemini-cli",
        session_hash: hashSessionId(rawSession, salt),
        model:
          attrs["gen_ai.request.model"] ??
          attrs["gen_ai.response.model"] ??
          attrs["model"] ??
          entry["model"] ??
          "unknown",
        input_tokens: inputTokens,
        cache_read_tokens: cacheReadTokens,
        output_tokens: outputTokens,
        thinking_tokens: thinkingTokens,
        context_used_pct: attrs["context_used_pct"] ?? null,
        tool_calls: firstNum(attrs["tool_calls"], entry["tool_calls"]),
        turn_index: firstNum(attrs["turn_index"], entry["turn_index"]),
        error_code: errorCode,
      },
      salt,
    );
  } catch {
    return null;
  }
}

export async function queryRollups(
  options: QueryRollupsOptions,
): Promise<RollupQueryResult> {
  const nowMs = options.nowMs ?? Date.now();
  const readonly = isReadonlyEnv(options.readonly);
  const rollupsDir = options.rollupsDir ?? getRollupsDir();
  const hourlyDir = join(rollupsDir, "hourly");
  const watermarksPath = join(rollupsDir, "watermarks.json");
  const catalog = options.models ?? [];
  const rules = options.normalizationRules;
  const tz = normalizeTimezone(options.timezone);
  const maxBuckets = Math.max(1, Math.min(90, options.maxBuckets ?? 31));

  // Obtain salt without writing to disk in readonly mode
  let salt = options.salt;
  if (!salt) {
    if (readonly) {
      try {
        salt = await getOrCreateLocalSalt(options.saltPath);
      } catch {
        salt = "readonly-ephemeral-salt";
      }
    } else {
      salt = await getOrCreateLocalSalt(options.saltPath);
    }
  }

  let lockPath: string | null = null;
  let canWrite = !readonly;
  if (canWrite) {
    lockPath = await acquireRollupLock(rollupsDir, options.lockTimeoutMs ?? 150);
    if (!lockPath) {
      // Lock contention timeout -> degrade gracefully to memory-only return
      canWrite = false;
    }
  }

  try {
    const pkgVersion = options.pkgVersion ?? getPackageVersion();
    const modelsFingerprint = computeModelsFingerprint({
      models: catalog,
      normalization_rules: rules,
    });
    const saltFingerprint = computeSaltFingerprint(salt);
    const currentFingerprint = `${pkgVersion}:${modelsFingerprint}:${saltFingerprint}`;
    const wmRes = await safeReadJson<WatermarksFile>(watermarksPath);

    let corruptDetected = wmRes.status === "corrupt";

    let existingHourlyFiles: string[] = [];
    try {
      const files = await readdir(hourlyDir);
      existingHourlyFiles = files.filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort();
    } catch {
      existingHourlyFiles = [];
    }

    let hasLegacyPeriodFiles = false;
    try {
      const rootFiles = await readdir(rollupsDir);
      hasLegacyPeriodFiles = rootFiles.some(
        (f) => f === "daily.json" || f === "weekly.json" || f === "monthly.json",
      );
    } catch {
      hasLegacyPeriodFiles = false;
    }

    let legacySchemaDetected = false;
    if (!corruptDetected) {
      for (const f of existingHourlyFiles) {
        const hRes = await safeReadJson<HourlyRollupFile>(join(hourlyDir, f));
        if (hRes.status === "corrupt") {
          corruptDetected = true;
          break;
        }
        if (hRes.status === "ok" && hRes.data.v !== 2) {
          legacySchemaDetected = true;
        }
      }
    }

    const hasExistingDiskRollups =
      wmRes.status === "ok" || existingHourlyFiles.length > 0 || hasLegacyPeriodFiles;

    const fingerprintMismatch =
      hasExistingDiskRollups &&
      (wmRes.status !== "ok" ||
        wmRes.data.v !== 2 ||
        wmRes.data.fingerprint !== currentFingerprint);

    const rebuildRequired =
      corruptDetected || fingerprintMismatch || legacySchemaDetected;

    interface PassResult {
      fallbackToCleanMemory: boolean;
      watermarks: WatermarksFile;
      hourlyCache: Map<string, HourlyRollupFile>;
      dirtyHourlyMonths: Set<string>;
      anyNewData: boolean;
    }

    const usageLogPath = options.usageLogPath ?? getUsageLogPath();
    const otelPath = options.geminiOtelPath ?? getDefaultGeminiTelemetryPath();
    const brainDir =
      options.brainDir === undefined ? getAgyBrainDir() : options.brainDir;
    const historyPath =
      options.historyPath === undefined ? getAgyHistoryPath() : options.historyPath;

    const runIngestionPass = async (useDiskRollups: boolean): Promise<PassResult> => {
      const watermarks: WatermarksFile =
        useDiskRollups && wmRes.status === "ok" && wmRes.data.sources
          ? {
              v: 2,
              fingerprint: currentFingerprint,
              pkg_version: pkgVersion,
              models_fingerprint: modelsFingerprint,
              salt_fingerprint: saltFingerprint,
              sources: { ...wmRes.data.sources },
            }
          : {
              v: 2,
              fingerprint: currentFingerprint,
              pkg_version: pkgVersion,
              models_fingerprint: modelsFingerprint,
              salt_fingerprint: saltFingerprint,
              sources: {},
            };

      const hourlyCache = new Map<string, HourlyRollupFile>();
      const dirtyHourlyMonths = new Set<string>();
      const diskSessionHashes = new Set<string>();

      const loadHourlyMonth = async (monthKey: string): Promise<HourlyRollupFile> => {
        const cached = hourlyCache.get(monthKey);
        if (cached) {
          return cached;
        }
        if (useDiskRollups) {
          const filePath = join(hourlyDir, `${monthKey}.json`);
          const res = await safeReadJson<HourlyRollupFile>(filePath);
          if (res.status === "ok" && res.data.buckets) {
            for (const entries of Object.values(res.data.buckets)) {
              for (const entry of entries) {
                for (const sh of entry.session_hashes) {
                  diskSessionHashes.add(sh);
                }
              }
            }
            hourlyCache.set(monthKey, res.data);
            return res.data;
          }
        }
        const empty: HourlyRollupFile = {
          v: 2,
          month: monthKey,
          updated_at: new Date(nowMs).toISOString(),
          buckets: {},
        };
        hourlyCache.set(monthKey, empty);
        return empty;
      };

      if (useDiskRollups) {
        for (const file of existingHourlyFiles) {
          const monthKey = file.replace(/\.json$/, "");
          await loadHourlyMonth(monthKey);
        }
      }

      let anyNewData = !useDiskRollups && rebuildRequired;

      const ingestRecords = async (newRecords: UsageRecord[]): Promise<void> => {
        for (const r of newRecords) {
          const tsMs = Date.parse(r.ts);
          if (Number.isNaN(tsMs)) {
            continue;
          }
          const monthKey = getUtcMonthKey(tsMs);
          const hourKey = getUtcHourKey(tsMs);

          const hourlyFile = await loadHourlyMonth(monthKey);
          mergeRecordIntoBucket(hourlyFile.buckets, hourKey, r, catalog, rules);
          hourlyFile.updated_at = new Date(nowMs).toISOString();
          dirtyHourlyMonths.add(monthKey);
          anyNewData = true;
        }
      };

      // 1. Incremental usage.jsonl
      const prevUsageWm = useDiskRollups ? watermarks.sources["usage_log"] : undefined;
      const usageInc = await readFileIncrementalLines(usageLogPath, prevUsageWm);
      if (usageInc && usageInc.lines.length > 0) {
        const parsedRecords: UsageRecord[] = [];
        for (const line of usageInc.lines) {
          const rec = parseUsageLogLine(line, salt);
          if (rec) parsedRecords.push(rec);
        }
        if (
          !canWrite &&
          useDiskRollups &&
          hasExistingDiskRollups &&
          parsedRecords.length > 0 &&
          (!prevUsageWm || usageInc.resetRequired)
        ) {
          return {
            fallbackToCleanMemory: true,
            watermarks,
            hourlyCache,
            dirtyHourlyMonths,
            anyNewData,
          };
        }
        await ingestRecords(parsedRecords);
        watermarks.sources["usage_log"] = {
          mtime_ms: usageInc.mtimeMs,
          byte_offset: usageInc.newOffset,
          updated_at: new Date(nowMs).toISOString(),
        };
        anyNewData = true;
      }

      // 2. Incremental gemini-otel (supports JSONL + multi-line pretty JSON + paired-event dedupe)
      const prevOtelWm = useDiskRollups ? watermarks.sources["gemini_otel"] : undefined;
      const otelInc = await readOtelIncrementalObjects(otelPath, prevOtelWm);
      if (otelInc && otelInc.objects.length > 0) {
        const parsedRecords: UsageRecord[] = [];
        for (const entry of dedupeGeminiOtelEntries(otelInc.objects)) {
          const rec = parseGeminiOtelEntry(entry, salt);
          if (rec) parsedRecords.push(rec);
        }
        if (
          !canWrite &&
          useDiskRollups &&
          hasExistingDiskRollups &&
          parsedRecords.length > 0 &&
          (!prevOtelWm || otelInc.resetRequired)
        ) {
          return {
            fallbackToCleanMemory: true,
            watermarks,
            hourlyCache,
            dirtyHourlyMonths,
            anyNewData,
          };
        }
        await ingestRecords(parsedRecords);
        watermarks.sources["gemini_otel"] = {
          mtime_ms: otelInc.mtimeMs,
          byte_offset: otelInc.newOffset,
          updated_at: new Date(nowMs).toISOString(),
        };
        anyNewData = true;
      }

      // 2b. Collect cli-*.log auth channel signals & background lightweight calls
      const prevBgWm = useDiskRollups ? watermarks.sources["cli_log_bg"] : undefined;
      const prevMaxTs = prevBgWm?.last_step_index ?? 0;
      const cliSinceMs = prevMaxTs > 0 ? Math.max(0, prevMaxTs - 60_000) : undefined;
      const effectiveCliLogDir =
        options.cliLogDir !== undefined
          ? options.cliLogDir
          : options.brainDir !== undefined && !process.env.AGYCRAFT_CLI_LOG_DIR
            ? null
            : undefined;
      const cliLogs =
        effectiveCliLogDir === null
          ? { authEvents: [], backgroundRecords: [], filesScanned: 0 }
          : await collectCliLogSignals({
              cliLogDir: effectiveCliLogDir,
              sinceMs: cliSinceMs,
              nowMs,
              salt,
              fallbackAuthMode: options.transcriptAuthMode,
              hasMixedAuth: options.hasMixedAuth,
            });

      if (cliLogs.backgroundRecords.length > 0) {
        const hasTsCount = prevBgWm?.last_ts_count !== undefined;
        const prevAtMaxCount = prevBgWm?.last_ts_count ?? 0;
        let seenAtPrevMax = 0;
        const freshBg = cliLogs.backgroundRecords.filter((r) => {
          const ts = Date.parse(r.ts);
          if (Number.isNaN(ts)) return false;
          if (ts > prevMaxTs) return true;
          if (hasTsCount && ts === prevMaxTs) {
            seenAtPrevMax += 1;
            return seenAtPrevMax > prevAtMaxCount;
          }
          return false;
        });
        if (freshBg.length > 0) {
          if (!canWrite && useDiskRollups && hasExistingDiskRollups && !prevBgWm) {
            return {
              fallbackToCleanMemory: true,
              watermarks,
              hourlyCache,
              dirtyHourlyMonths,
              anyNewData,
            };
          }
          await ingestRecords(freshBg);
          const maxBgTs = freshBg.reduce((mx, r) => Math.max(mx, Date.parse(r.ts) || 0), prevMaxTs);
          const countAtMaxTs = cliLogs.backgroundRecords.reduce(
            (cnt, r) => (Date.parse(r.ts) === maxBgTs ? cnt + 1 : cnt),
            0,
          );
          watermarks.sources["cli_log_bg"] = {
            mtime_ms: maxBgTs,
            byte_offset: freshBg.length,
            last_step_index: maxBgTs,
            last_ts_count: countAtMaxTs,
            updated_at: new Date(nowMs).toISOString(),
          };
          anyNewData = true;
        }
      }

      // 3. Incremental AGY brain transcripts (skip cold > 30d dirs)
      if (brainDir) {
        const coldThresholdMs =
          nowMs - (options.coldBrainDays ?? DEFAULT_COLD_BRAIN_DAYS) * 86400_000;
        const projectIndex = await buildConversationProjectIndex(historyPath, salt);
        let sessionDirs: string[] = [];
        try {
          const entries = await readdir(brainDir, { withFileTypes: true });
          sessionDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
        } catch {
          sessionDirs = [];
        }

        for (const sessionId of sessionDirs) {
          const transcriptPath = join(
            brainDir,
            sessionId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          let st;
          try {
            st = await stat(transcriptPath);
          } catch {
            continue;
          }
          if (st.mtimeMs < coldThresholdMs) {
            // Skip cold brain directories (> 30 days since last update)
            continue;
          }
          const sessionHash = hashSessionId(sessionId, salt);
          const wmKey = `transcript:${sessionHash}`;
          const prevWm = useDiskRollups ? watermarks.sources[wmKey] : undefined;
          const inc = await readFileIncrementalLines(transcriptPath, prevWm);
          if (!inc || inc.lines.length === 0) {
            continue;
          }

          if (
            !canWrite &&
            useDiskRollups &&
            (!prevWm || inc.resetRequired) &&
            diskSessionHashes.has(sessionHash)
          ) {
            return {
              fallbackToCleanMemory: true,
              watermarks,
              hourlyCache,
              dirtyHourlyMonths,
              anyNewData,
            };
          }

          const projectHash = projectIndex.get(sessionId) ?? null;
          const prevLastStep = inc.resetRequired ? -1 : (prevWm?.last_step_index ?? -1);
          let maxStepIndex = prevLastStep;
          let lastSeenModel: string | null = inc.resetRequired ? null : (prevWm?.last_model ?? null);
          const parsedEvents: Record<string, unknown>[] = [];
          const modelFreq = new Map<string, number>();

          for (const line of inc.lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed) as Record<string, unknown>;
              parsedEvents.push(obj);
              const uObj =
                obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)
                  ? (obj.usage as Record<string, unknown>)
                  : {};
              const typeUpper = typeof obj.type === "string" ? obj.type.toUpperCase() : "";
              const em = extractTranscriptExplicitModel(obj, uObj);
              if (
                typeUpper !== "CHECKPOINT" &&
                em !== null &&
                !isPlaceholderOrUnknownModel(em)
              ) {
                modelFreq.set(em, (modelFreq.get(em) ?? 0) + 1);
              }
            } catch {
              continue;
            }
          }

          let dominantModel: string | null = null;
          let dominantCount = 0;
          for (const [m, count] of modelFreq.entries()) {
            if (count > dominantCount) {
              dominantCount = count;
              dominantModel = m;
            }
          }

          if (
            lastSeenModel === null &&
            dominantModel === null &&
            prevWm &&
            !inc.resetRequired &&
            prevWm.byte_offset > 0
          ) {
            try {
              const headText = await readFile(transcriptPath, "utf8");
              const headFreq = new Map<string, number>();
              for (const rawLine of headText.split("\n")) {
                const t = rawLine.trim();
                if (!t) continue;
                try {
                  const hObj = JSON.parse(t) as Record<string, unknown>;
                  const hUsage =
                    hObj.usage && typeof hObj.usage === "object" && !Array.isArray(hObj.usage)
                      ? (hObj.usage as Record<string, unknown>)
                      : {};
                  const hType = typeof hObj.type === "string" ? hObj.type.toUpperCase() : "";
                  const hm = extractTranscriptExplicitModel(hObj, hUsage);
                  if (hType !== "CHECKPOINT" && hm !== null && !isPlaceholderOrUnknownModel(hm)) {
                    headFreq.set(hm, (headFreq.get(hm) ?? 0) + 1);
                  }
                } catch {
                  continue;
                }
              }
              let headTopCount = 0;
              for (const [hm, hCount] of headFreq.entries()) {
                if (hCount > headTopCount) {
                  headTopCount = hCount;
                  dominantModel = hm;
                }
              }
            } catch {
              // Ignore fallback read failure
            }
          }

          const parsedRecords: UsageRecord[] = [];

          for (const parsed of parsedEvents) {
            const usageObj =
              parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
                ? (parsed.usage as Record<string, unknown>)
                : {};
            const typeStr = typeof parsed.type === "string" ? parsed.type.toUpperCase() : "";
            const explicitModel = extractTranscriptExplicitModel(parsed, usageObj);
            if (
              typeStr !== "CHECKPOINT" &&
              explicitModel !== null &&
              !isPlaceholderOrUnknownModel(explicitModel)
            ) {
              lastSeenModel = explicitModel;
            }

            const stepIdx = typeof parsed.step_index === "number" ? parsed.step_index : undefined;
            if (
              stepIdx !== undefined &&
              prevLastStep >= 0 &&
              stepIdx <= prevLastStep
            ) {
              continue;
            }
            const tsMs = extractStructuralTimestampMs(parsed);
            if (tsMs === null || tsMs > nowMs + 60_000) continue;
            const num = (...vals: unknown[]): number => {
              for (const v of vals) {
                if (v === null || v === undefined || v === "") continue;
                const n = typeof v === "number" ? v : Number(v);
                if (Number.isFinite(n) && n >= 0) return Math.floor(n);
              }
              return 0;
            };
            const rawInput = num(parsed.input_tokens, usageObj.input_tokens, usageObj.prompt_tokens);
            const rawCacheRead = num(
              parsed.cache_read_tokens,
              usageObj.cache_read_tokens,
              usageObj.cached_content_token_count,
            );
            const rawOutput = num(
              parsed.output_tokens,
              usageObj.output_tokens,
              usageObj.completion_tokens,
            );
            if (typeStr !== "PLANNER_RESPONSE" && rawInput + rawCacheRead === 0 && rawOutput === 0) {
              continue;
            }
            if (rawInput + rawCacheRead === 0 && rawOutput === 0) {
              continue;
            }
            if (stepIdx !== undefined && stepIdx > maxStepIndex) {
              maxStepIndex = stepIdx;
            }

            const attributedModel =
              typeStr === "CHECKPOINT" || !explicitModel
                ? (lastSeenModel ?? dominantModel ?? "unknown")
                : explicitModel;

            const resolvedAuthMode =
              cliLogs.authEvents.length > 0 || options.hasMixedAuth
                ? resolveAuthModeFromCliLogs(cliLogs.authEvents, tsMs, {
                    fallbackAuthMode: options.transcriptAuthMode ?? "unknown",
                    hasMixedAuth: options.hasMixedAuth,
                  })
                : (options.transcriptAuthMode ?? "unknown");

            parsedRecords.push(
              sanitizeUsagePayload(
                {
                  ts: new Date(tsMs).toISOString(),
                  provider: "antigravity",
                  product: "agy",
                  session_id: sessionId,
                  model: attributedModel,
                  input_tokens: rawInput,
                  cache_read_tokens: rawCacheRead,
                  output_tokens: rawOutput,
                  thinking_tokens: 0,
                  tool_calls: 0,
                  turn_index: stepIdx ?? 0,
                  project_hash: projectHash,
                  auth_mode: resolvedAuthMode,
                },
                salt,
              ),
            );
          }

          await ingestRecords(parsedRecords);
          watermarks.sources[wmKey] = {
            mtime_ms: inc.mtimeMs,
            byte_offset: inc.newOffset,
            ...(maxStepIndex >= 0 ? { last_step_index: maxStepIndex } : {}),
            ...(lastSeenModel ? { last_model: lastSeenModel } : {}),
            updated_at: new Date(nowMs).toISOString(),
          };
          anyNewData = true;
        }
      }

      const hasSandboxOverrides =
        options.usageLogPath !== undefined ||
        options.geminiOtelPath !== undefined ||
        options.brainDir !== undefined;

      // 4. Incremental Claude Code (~/.claude/projects/**/*.jsonl)
      const effectiveClaudeDir = resolveMultiplatformDir(
        options.claudeDir,
        "AGYCRAFT_CLAUDE_DIR",
        hasSandboxOverrides,
      );
      if (effectiveClaudeDir !== null) {
        const claudeFiles = await listClaudeCodeFiles(effectiveClaudeDir);
        for (const filePath of claudeFiles) {
          const wmKey = `claude_code:${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
          const prevWm = useDiskRollups ? watermarks.sources[wmKey] : undefined;
          const inc = await readFileIncrementalLines(filePath, prevWm);
          if (!inc || inc.lines.length === 0) {
            continue;
          }
          if (
            !canWrite &&
            useDiskRollups &&
            hasExistingDiskRollups &&
            (!prevWm || inc.resetRequired)
          ) {
            return {
              fallbackToCleanMemory: true,
              watermarks,
              hourlyCache,
              dirtyHourlyMonths,
              anyNewData,
            };
          }
          const fallbackSessionId = basename(filePath, ".jsonl") || "claude-code-session";
          const parsedRecords = parseClaudeCodeLines(inc.lines, {
            salt,
            fallbackSessionId,
          });
          if (parsedRecords.length > 0) {
            await ingestRecords(parsedRecords);
          }
          watermarks.sources[wmKey] = {
            mtime_ms: inc.mtimeMs,
            byte_offset: inc.newOffset,
            updated_at: new Date(nowMs).toISOString(),
          };
          anyNewData = true;
        }
      }

      // 5. Incremental Codex CLI (~/.codex/sessions/**/*.jsonl)
      const effectiveCodexDir = resolveMultiplatformDir(
        options.codexDir,
        "AGYCRAFT_CODEX_DIR",
        hasSandboxOverrides,
      );
      if (effectiveCodexDir !== null) {
        const codexFiles = await listCodexFiles(effectiveCodexDir);
        for (const filePath of codexFiles) {
          const wmKey = `codex:${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
          const prevWm = useDiskRollups ? watermarks.sources[wmKey] : undefined;
          const inc = await readFileIncrementalLines(filePath, prevWm);
          if (!inc || inc.lines.length === 0) {
            continue;
          }
          if (
            !canWrite &&
            useDiskRollups &&
            hasExistingDiskRollups &&
            (!prevWm || inc.resetRequired)
          ) {
            return {
              fallbackToCleanMemory: true,
              watermarks,
              hourlyCache,
              dirtyHourlyMonths,
              anyNewData,
            };
          }
          const fallbackSessionId = basename(filePath, ".jsonl") || "codex-session";
          const parsed = parseCodexLines(inc.lines, {
            salt,
            fallbackSessionId,
            initialModel: prevWm?.last_model,
          });
          if (parsed.records.length > 0) {
            await ingestRecords(parsed.records);
          }
          watermarks.sources[wmKey] = {
            mtime_ms: inc.mtimeMs,
            byte_offset: inc.newOffset,
            ...(parsed.lastModel ? { last_model: parsed.lastModel } : prevWm?.last_model ? { last_model: prevWm.last_model } : {}),
            updated_at: new Date(nowMs).toISOString(),
          };
          anyNewData = true;
        }
      }

      return {
        fallbackToCleanMemory: false,
        watermarks,
        hourlyCache,
        dirtyHourlyMonths,
        anyNewData,
      };
    };

    let passResult = await runIngestionPass(!rebuildRequired);
    if (passResult.fallbackToCleanMemory) {
      passResult = await runIngestionPass(false);
    }

    const {
      watermarks,
      hourlyCache,
      dirtyHourlyMonths,
      anyNewData,
    } = passResult;

    // Persist dirty rollups and watermarks atomically if writable
    if (canWrite && anyNewData) {
      if (rebuildRequired) {
        await cleanupRollupsDirKeepLock(rollupsDir);
      }
      for (const monthKey of dirtyHourlyMonths) {
        const hf = hourlyCache.get(monthKey);
        if (hf) {
          await atomicWriteJson(join(hourlyDir, `${monthKey}.json`), hf);
        }
      }
      await atomicWriteJson(watermarksPath, watermarks);
    }

    const cutoffMs =
      options.window === "all"
        ? Number.NEGATIVE_INFINITY
        : nowMs - WINDOW_MS[options.window];

    // Aggregate from hourly UTC buckets into target granularity + timezone
    const aggregated = new Map<
      string,
      { counters: RollupCounters; sessions: Set<string> }
    >();
    const totalSessions = new Set<string>();
    const unattributedSessions = new Set<string>();
    const totals = emptyCounters();

    const productFilter = options.product ?? "all";
    const scope = options.scope ?? "global";
    const authFilter = options.authMode ?? "all";

    for (const hf of hourlyCache.values()) {
      for (const [hourUtcKey, entries] of Object.entries(hf.buckets)) {
        const hourMs = Date.parse(hourUtcKey);
        if (Number.isNaN(hourMs) || hourMs + 3600_000 <= cutoffMs || hourMs > nowMs + 3600_000) {
          continue;
        }
        const targetBucketKey = formatBucketKey(hourMs, options.granularity, tz);
        for (const entry of entries) {
          if (productFilter !== "all" && entry.product !== productFilter) {
            continue;
          }
          if (authFilter !== "all" && entry.auth_mode !== authFilter) {
            continue;
          }
          if (!entry.project_hash) {
            for (const sh of entry.session_hashes) {
              unattributedSessions.add(sh);
            }
          }
          if (scope === "project") {
            if (!options.projectHash || entry.project_hash !== options.projectHash) {
              continue;
            }
          }

          let bucketAgg = aggregated.get(targetBucketKey);
          if (!bucketAgg) {
            bucketAgg = { counters: emptyCounters(), sessions: new Set<string>() };
            aggregated.set(targetBucketKey, bucketAgg);
          }

          // Recompute USD estimates from current model catalog so pricing updates never drift from token-window
          const repriced = entry.model
            ? estimateTokenCosts(
                {
                  model: normalizeModelId(entry.model, catalog, rules),
                  uncachedInputTokens: entry.uncached_input_tokens,
                  cacheReadTokens: entry.cache_read_tokens,
                  outputTokens: entry.output_tokens,
                },
                catalog,
                rules,
              )
            : null;
          const entryTotalUsd = repriced ? repriced.totalUsd : entry.estimated_total_usd;
          const entryCacheSavingsUsd = repriced
            ? repriced.cacheSavingsUsd
            : entry.estimated_cache_savings_usd;

          const c = bucketAgg.counters;
          c.requests += entry.requests;
          c.uncached_input_tokens += entry.uncached_input_tokens;
          c.cache_read_tokens += entry.cache_read_tokens;
          c.input_tokens += entry.input_tokens;
          c.output_tokens += entry.output_tokens;
          c.thinking_tokens += entry.thinking_tokens;
          c.total_tokens += entry.total_tokens;
          c.error_count += entry.error_count;
          c.rate_limit_429_count += entry.rate_limit_429_count;
          c.below_kv_cache_threshold_requests += entry.below_kv_cache_threshold_requests;
          c.estimated_total_usd += entryTotalUsd;
          c.estimated_cache_savings_usd += entryCacheSavingsUsd;

          totals.requests += entry.requests;
          totals.uncached_input_tokens += entry.uncached_input_tokens;
          totals.cache_read_tokens += entry.cache_read_tokens;
          totals.input_tokens += entry.input_tokens;
          totals.output_tokens += entry.output_tokens;
          totals.thinking_tokens += entry.thinking_tokens;
          totals.total_tokens += entry.total_tokens;
          totals.error_count += entry.error_count;
          totals.rate_limit_429_count += entry.rate_limit_429_count;
          totals.below_kv_cache_threshold_requests +=
            entry.below_kv_cache_threshold_requests;
          totals.estimated_total_usd += entryTotalUsd;
          totals.estimated_cache_savings_usd += entryCacheSavingsUsd;

          for (const sh of entry.session_hashes) {
            bucketAgg.sessions.add(sh);
            totalSessions.add(sh);
          }
        }
      }
    }

    totals.estimated_total_usd = round4(totals.estimated_total_usd);
    totals.estimated_cache_savings_usd = round4(totals.estimated_cache_savings_usd);

    const allBuckets: TimeSeriesBucket[] = [...aggregated.entries()]
      .filter(([, v]) => v.counters.requests > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([bucket, v]) => ({
        bucket,
        ...v.counters,
        estimated_total_usd: round4(v.counters.estimated_total_usd),
        estimated_cache_savings_usd: round4(v.counters.estimated_cache_savings_usd),
        session_count: v.sessions.size,
        cache_hit_rate_pct:
          v.counters.input_tokens > 0
            ? Math.round((v.counters.cache_read_tokens / v.counters.input_tokens) * 1000) / 10
            : 0,
      }));

    const truncated = allBuckets.length > maxBuckets;
    const returned = truncated ? allBuckets.slice(-maxBuckets) : allBuckets;

    const costBreakdown =
      options.window === "5h" || options.window === "24h" || options.window === "7d"
        ? aggregateHourlyFilesToCostWindow(
            [...hourlyCache.values()],
            options.window,
            catalog,
            nowMs,
            rules,
          )
        : undefined;

    return {
      time_series: returned,
      time_series_meta: {
        granularity: options.granularity,
        timezone: tz,
        total_buckets: allBuckets.length,
        returned_buckets: returned.length,
        max_buckets: maxBuckets,
        truncated,
        source: canWrite ? "rollups" : "memory_fallback",
      },
      summary_totals: {
        ...totals,
        session_count: totalSessions.size,
        cache_hit_rate_pct:
          totals.input_tokens > 0
            ? Math.round((totals.cache_read_tokens / totals.input_tokens) * 1000) / 10
            : 0,
        unattributed_sessions_excluded: unattributedSessions.size,
      },
      ...(costBreakdown ? { cost_breakdown: costBreakdown } : {}),
    };
  } finally {
    await releaseLock(lockPath);
  }
}

export type CostSummaryWindow = "5h" | "24h" | "7d";

export interface ModelAuthCostRow {
  model: string;
  auth_mode: AuthMode;
  lifecycle: string;
  deprecated_date: string | null;
  replacement_model_id: string | null;
  requests: number;
  estimated_requests: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_rate_pct: number;
  estimated_total_usd: number;
  estimated_cache_savings_usd: number;
  rate_limit_429_count: number;
}

export interface AuthChannelCostGroup {
  auth_mode: AuthMode;
  label: string;
  requests: number;
  total_tokens: number;
  estimated_total_usd: number;
  estimated_cache_savings_usd: number;
  rate_limit_429_count: number;
}

export interface DeprecatedModelInUse {
  model: string;
  lifecycle: string;
  deprecated_date: string | null;
  replacement_model_id: string | null;
  requests: number;
}

export interface RollupWindowCostSummary {
  window: CostSummaryWindow;
  by_model_auth: ModelAuthCostRow[];
  by_auth_channel: AuthChannelCostGroup[];
  deprecated_models_in_use: DeprecatedModelInUse[];
  rate_limit_429_count: number;
  total_requests: number;
  total_tokens: number;
}

export interface ReadRollupCostSummaryResult {
  has_cache: boolean;
  windows: Record<CostSummaryWindow, RollupWindowCostSummary>;
}

function getAuthChannelLabel(authMode: AuthMode): string {
  switch (authMode) {
    case "google_oauth":
      return "Shadow Cost (Shared Quota Pressure)";
    case "gcp_adc":
    case "api_key":
      return "Estimated GCP / API Spend";
    default:
      return "Unattributed Est.";
  }
}

export function aggregateHourlyFilesToCostWindow(
  hourlyFiles: HourlyRollupFile[],
  window: CostSummaryWindow,
  catalog: ModelEntry[],
  nowMs: number,
  rules?: NormalizationRules,
): RollupWindowCostSummary {
  const cutoffMs = nowMs - WINDOW_MS[window];
  const modelAuthMap = new Map<string, ModelAuthCostRow>();
  const authGroupMap = new Map<AuthMode, AuthChannelCostGroup>();
  const deprecatedMap = new Map<string, DeprecatedModelInUse>();

  let totalRequests = 0;
  let totalTokens = 0;
  let total429 = 0;

  for (const hf of hourlyFiles) {
    for (const [hourUtcKey, entries] of Object.entries(hf.buckets)) {
      const hourMs = Date.parse(hourUtcKey);
      if (
        Number.isNaN(hourMs) ||
        hourMs + 3600_000 <= cutoffMs ||
        hourMs > nowMs + 3600_000
      ) {
        continue;
      }

      for (const entry of entries) {
        const canonicalModel = normalizeModelId(entry.model ?? "unknown", catalog, rules);
        const matchedEntry = findModelEntry(canonicalModel, catalog, rules);
        const lifecycle = matchedEntry?.lifecycle ?? "active";
        const deprecatedDate = matchedEntry?.deprecated_date ?? null;
        const replacementModelId = matchedEntry?.replacement_model_id ?? null;

        const isZeroUnknown = isZeroTokenUnknownLifecycleEvent({
          model: canonicalModel,
          input_tokens: entry.input_tokens,
          cache_read_tokens: entry.cache_read_tokens,
          output_tokens: entry.output_tokens,
        });

        const repriced = isZeroUnknown
          ? { totalUsd: 0, cacheSavingsUsd: 0 }
          : estimateTokenCosts(
              {
                model: canonicalModel,
                uncachedInputTokens: entry.uncached_input_tokens,
                cacheReadTokens: entry.cache_read_tokens,
                outputTokens: entry.output_tokens,
              },
              catalog,
              rules,
            );

        const authMode: AuthMode = entry.auth_mode ?? "unknown";
        if (!isZeroUnknown) {
          const key = `${canonicalModel}\u0000${authMode}`;
          let row = modelAuthMap.get(key);
          if (!row) {
            row = {
              model: canonicalModel,
              auth_mode: authMode,
              lifecycle,
              deprecated_date: deprecatedDate,
              replacement_model_id: replacementModelId,
              requests: 0,
              estimated_requests: 0,
              uncached_input_tokens: 0,
              cache_read_tokens: 0,
              input_tokens: 0,
              output_tokens: 0,
              total_tokens: 0,
              cache_hit_rate_pct: 0,
              estimated_total_usd: 0,
              estimated_cache_savings_usd: 0,
              rate_limit_429_count: 0,
            };
            modelAuthMap.set(key, row);
          }

          row.requests += entry.requests;
          row.estimated_requests += entry.estimated_requests ?? 0;
          row.uncached_input_tokens += entry.uncached_input_tokens;
          row.cache_read_tokens += entry.cache_read_tokens;
          row.input_tokens += entry.input_tokens;
          row.output_tokens += entry.output_tokens;
          row.total_tokens += entry.total_tokens;
          row.estimated_total_usd += repriced.totalUsd;
          row.estimated_cache_savings_usd += repriced.cacheSavingsUsd;
          row.rate_limit_429_count += entry.rate_limit_429_count;
        }

        let group = authGroupMap.get(authMode);
        if (!group) {
          group = {
            auth_mode: authMode,
            label: getAuthChannelLabel(authMode),
            requests: 0,
            total_tokens: 0,
            estimated_total_usd: 0,
            estimated_cache_savings_usd: 0,
            rate_limit_429_count: 0,
          };
          authGroupMap.set(authMode, group);
        }
        group.requests += entry.requests;
        group.total_tokens += entry.total_tokens;
        group.estimated_total_usd += repriced.totalUsd;
        group.estimated_cache_savings_usd += repriced.cacheSavingsUsd;
        group.rate_limit_429_count += entry.rate_limit_429_count;

        if (!isZeroUnknown && (lifecycle === "deprecated" || lifecycle === "removed")) {
          const dep = deprecatedMap.get(canonicalModel) ?? {
            model: canonicalModel,
            lifecycle,
            deprecated_date: deprecatedDate,
            replacement_model_id: replacementModelId,
            requests: 0,
          };
          dep.requests += entry.requests;
          deprecatedMap.set(canonicalModel, dep);
        }

        totalRequests += entry.requests;
        totalTokens += entry.total_tokens;
        total429 += entry.rate_limit_429_count;
      }
    }
  }

  const byModelAuth = [...modelAuthMap.values()]
    .map((r) => ({
      ...r,
      estimated_total_usd: round4(r.estimated_total_usd),
      estimated_cache_savings_usd: round4(r.estimated_cache_savings_usd),
      cache_hit_rate_pct:
        r.input_tokens > 0
          ? Math.round((r.cache_read_tokens / r.input_tokens) * 1000) / 10
          : 0,
    }))
    .sort((a, b) => b.estimated_total_usd - a.estimated_total_usd || b.total_tokens - a.total_tokens);

  const authOrder: Record<string, number> = {
    google_oauth: 0,
    gcp_vertex_adc: 1,
    gcp_adc: 1,
    gemini_api_key: 2,
    api_key: 2,
    vertex_express_key: 3,
    unknown: 99,
  };
  const byAuthChannel = [...authGroupMap.values()]
    .map((g) => ({
      ...g,
      estimated_total_usd: round4(g.estimated_total_usd),
      estimated_cache_savings_usd: round4(g.estimated_cache_savings_usd),
    }))
    .sort((a, b) => (authOrder[a.auth_mode] ?? 50) - (authOrder[b.auth_mode] ?? 50));

  return {
    window,
    by_model_auth: byModelAuth,
    by_auth_channel: byAuthChannel,
    deprecated_models_in_use: [...deprecatedMap.values()].sort(
      (a, b) => b.requests - a.requests,
    ),
    rate_limit_429_count: total429,
    total_requests: totalRequests,
    total_tokens: totalTokens,
  };
}

async function readSaltReadonly(
  rollupsDir: string,
  explicitSalt?: string,
  explicitSaltPath?: string,
): Promise<string | null> {
  if (explicitSalt && explicitSalt.trim().length > 0) {
    return explicitSalt.trim();
  }
  const candidates = [
    ...(explicitSaltPath ? [explicitSaltPath] : []),
    join(dirname(rollupsDir), ".salt"),
    ...(rollupsDir === getRollupsDir() ? [getSaltFilePath()] : []),
  ];
  for (const candidate of candidates) {
    try {
      const content = (await readFile(candidate, "utf8")).trim();
      if (content.length > 0) {
        return content;
      }
    } catch {
      // Ignore missing candidate
    }
  }
  return null;
}

/**
 * Ultra-fast, zero-write, lock-free reader for doctor cost_summary.
 * Only reads current-month (and boundary previous-month) hourly/YYYY-MM.json files.
 * Never scans brainDir, never acquires locks, and never writes to disk.
 * Ignores stale/mismatched fingerprint caches cleanly without migration.
 */
export async function readRollupCostSummary(options?: {
  rollupsDir?: string;
  models?: ModelEntry[];
  normalizationRules?: NormalizationRules;
  pkgVersion?: string;
  saltPath?: string;
  salt?: string;
  nowMs?: number;
}): Promise<ReadRollupCostSummaryResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const rollupsDir = options?.rollupsDir ?? getRollupsDir();
  const hourlyDir = join(rollupsDir, "hourly");
  const watermarksPath = join(rollupsDir, "watermarks.json");
  const catalog = options?.models ?? [];
  const rules = options?.normalizationRules;
  const pkgVersion = options?.pkgVersion ?? getPackageVersion();
  const modelsFingerprint = computeModelsFingerprint({
    models: catalog,
    normalization_rules: rules,
  });

  const wmRes = await safeReadJson<WatermarksFile>(watermarksPath);
  let fingerprintValid = false;
  if (wmRes.status === "ok" && wmRes.data.v === 2 && typeof wmRes.data.fingerprint === "string") {
    const salt = await readSaltReadonly(rollupsDir, options?.salt, options?.saltPath);
    if (salt !== null) {
      const expectedFp = `${pkgVersion}:${modelsFingerprint}:${computeSaltFingerprint(salt)}`;
      fingerprintValid = wmRes.data.fingerprint === expectedFp;
    } else {
      fingerprintValid = wmRes.data.fingerprint.startsWith(`${pkgVersion}:${modelsFingerprint}:`);
    }
  }

  const hourlyFiles: HourlyRollupFile[] = [];
  if (fingerprintValid) {
    const monthKeys = [...new Set([getUtcMonthKey(nowMs), getUtcMonthKey(nowMs - WINDOW_MS["7d"])])];
    for (const mk of monthKeys) {
      const res = await safeReadJson<HourlyRollupFile>(join(hourlyDir, `${mk}.json`));
      if (res.status === "ok" && res.data.v === 2 && res.data.buckets) {
        hourlyFiles.push(res.data);
      }
    }
  }

  const hasCache = fingerprintValid && hourlyFiles.length > 0;
  return {
    has_cache: hasCache,
    windows: {
      "5h": aggregateHourlyFilesToCostWindow(hourlyFiles, "5h", catalog, nowMs, rules),
      "24h": aggregateHourlyFilesToCostWindow(hourlyFiles, "24h", catalog, nowMs, rules),
      "7d": aggregateHourlyFilesToCostWindow(hourlyFiles, "7d", catalog, nowMs, rules),
    },
  };
}
