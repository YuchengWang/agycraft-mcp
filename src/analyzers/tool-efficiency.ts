import { createHash } from "node:crypto";
import path from "node:path";
import type { TranscriptStructuralMeta } from "../collectors/transcript-meta.js";
import type { SupportedLocale } from "../i18n.js";
import type { SavingRecommendation } from "./antipatterns.js";

export interface ToolReadEvent {
  ts?: number;
  path: string;
  startLine?: number;
  endLine?: number;
  estimatedTokens?: number;
}

export interface ToolCallEvent {
  ts?: number;
  tool: string;
  turn?: number;
  isBatch?: boolean;
  /** Optional command string inspected only for compact flags; never emitted raw. */
  command?: string;
  args?: Record<string, unknown>;
  outputBytes?: number;
  estimatedTokens?: number;
  action?: string;
}

export interface SerialFragmentCounts {
  totalRunCommands?: number;
  serialRunCommands?: number;
  maxRunCommandStreak?: number;
  totalReadFiles?: number;
  serialReadFiles?: number;
  maxReadFileStreak?: number;
}

export interface SubagentRoutingEvent {
  taskType?: string;
  description?: string;
  requestedModel?: string;
  routedModel?: string;
  isReadOnly?: boolean;
  isLightweight?: boolean;
  estimatedTokens?: number;
}

export interface ToolEfficiencyInput {
  readEvents?: ToolReadEvent[];
  toolCalls?: ToolCallEvent[];
  serialCounts?: SerialFragmentCounts;
  subagentEvents?: SubagentRoutingEvent[];
  transcriptMeta?: TranscriptStructuralMeta | null;
}

export interface ToolEfficiencyOptions {
  locale?: SupportedLocale;
  duplicateReadWindowMinutes?: number;
  pollingWindowSeconds?: number;
  noisyCommandByteThreshold?: number;
}

export interface DuplicateReadTopFile {
  file: string;
  duplicate_hits: number;
  consecutive_full_reads: number;
  estimated_wasted_tokens: number;
}

export interface IntervalDuplicateReadsReport {
  window_minutes: number;
  total_reads: number;
  duplicate_hits: number;
  consecutive_full_reads: number;
  duplicate_rate_pct: number;
  estimated_wasted_tokens: number;
  top_files: DuplicateReadTopFile[];
}

export interface SerialFragmentCallsReport {
  total_run_commands: number;
  serial_run_commands: number;
  serial_run_command_ratio_pct: number;
  max_run_command_streak: number;
  total_read_files: number;
  serial_read_files: number;
  serial_read_file_ratio_pct: number;
  max_read_file_streak: number;
  combined_serial_ratio_pct: number;
  max_streak: number;
}

export interface NoisyCommandsReport {
  byte_threshold: number;
  total_commands: number;
  noisy_count: number;
  noisy_ratio_pct: number;
  total_noisy_bytes: number;
  estimated_wasted_tokens: number;
}

export interface McpPollingStormReport {
  window_seconds: number;
  total_polling_calls: number;
  repeat_hits: number;
  max_streak: number;
  storm_detected: boolean;
  polling_tools: string[];
  estimated_wasted_tokens: number;
}

export interface SubagentRoutingMismatchReport {
  total_subagent_calls: number;
  lightweight_calls: number;
  mismatched_calls: number;
  mismatch_ratio_pct: number;
  inherit_count: number;
  heavy_model_count: number;
  heavy_models: string[];
}

export interface ToolEfficiencyReport {
  interval_duplicate_reads: IntervalDuplicateReadsReport;
  serial_fragment_calls: SerialFragmentCallsReport;
  noisy_commands: NoisyCommandsReport;
  mcp_polling_storm: McpPollingStormReport;
  subagent_routing_mismatch: SubagentRoutingMismatchReport;
}

const DEFAULT_DUP_READ_WINDOW_MINUTES = 60;
const DEFAULT_POLLING_WINDOW_SECONDS = 60;
const DEFAULT_NOISY_BYTE_THRESHOLD = 8192;

const READ_TOOL_NAMES = new Set(["read_file", "view_file"]);
const RUN_COMMAND_NAMES = new Set(["run_command"]);
const BATCH_RUN_NAMES = new Set(["mcp_agy-fast_fast_run_checks", "run_checks"]);
const BATCH_READ_NAMES = new Set(["mcp_agy-fast_fast_read_slices", "read_slices"]);
const ACTION_POLLING_TOOLS = new Set(["manage_task", "manage_subagents"]);
const POLLING_ACTIONS = new Set(["status", "list"]);
const ALWAYS_POLLING_TOOLS = new Set(["command_status", "read_board", "list_tasks"]);
const STATUS_LIST_TOOL_RE =
  /^list_(?:tasks|jobs|sessions|runs|processes|subagents|workers|builds|deployments|executions|pipelines|operations|queues)$/;
const HOME_USER_REL_RE = /^~[^/\s]*\//;

const COMPACT_FLAG_RE =
  /(?:--stat\b|--quiet\b|\s-q\b|^-[q]\b|--short\b|\s-s\b|--compact\b|--oneline\b|--name-only\b|--name-status\b|\|\s*(?:head|tail|wc|jq|cut)\b|\boutputMode\s*[:=]\s*["']?compact["']?)/i;

const LIGHTWEIGHT_TASK_RE =
  /(read[-_\s]?only|explor|search|grep|find|audit|image|vision|screenshot|summary|summariz|unit[-_\s]?test|\btest\b|lint|format|mechanic|lightweight|simple|scan|outline|lookup|fetch)/i;

const HEAVY_MODEL_RE = /(neon|carbon|pro|ultra|opus)/i;
const WINDOWS_ABS_RE = /^[a-zA-Z]:\//;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function pct(part: number, total: number): number {
  return total > 0 ? round1((part / total) * 100) : 0;
}

function normalizePathKey(raw: string): string {
  const unified = raw.trim().replace(/\\/g, "/");
  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

/**
 * Redact a file path so absolute private paths are never emitted in reports.
 * - Absolute paths (POSIX, home-relative, or Windows drive) become `<basename>#<sha256_8>`.
 * - Relative paths with parent traversal (`..`) also get hashed.
 * - Clean relative paths keep at most their normalized relative form.
 */
export function redactFilePath(raw: string): string {
  const normalized = normalizePathKey(raw);
  if (!normalized) {
    return "unknown";
  }
  const base = path.posix.basename(normalized) || "file";
  const isAbsolute =
    normalized.startsWith("/") ||
    HOME_USER_REL_RE.test(normalized) ||
    WINDOWS_ABS_RE.test(normalized) ||
    normalized.includes("/Users/") ||
    normalized.includes("/home/") ||
    normalized.includes("..");
  if (isAbsolute) {
    const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
    return `${base}#${hash}`;
  }
  return normalized;
}

interface NormalizedReadEntry {
  ts?: number;
  start: number;
  end: number;
  isFull: boolean;
  estimatedTokens: number;
}

function estimateReadTokens(start: number, end: number, isFull: boolean, provided?: number): number {
  if (typeof provided === "number" && Number.isFinite(provided) && provided >= 0) {
    return Math.round(provided);
  }
  if (isFull || !Number.isFinite(end)) {
    return 1200;
  }
  const lineCount = Math.max(1, end - start + 1);
  return Math.min(4000, Math.max(100, lineCount * 12));
}

function analyzeIntervalDuplicateReads(
  readEvents: ToolReadEvent[] | undefined,
  windowMinutes: number,
  transcriptMeta?: TranscriptStructuralMeta | null,
): IntervalDuplicateReadsReport {
  if (!readEvents || readEvents.length === 0) {
    const fallbackHits = transcriptMeta?.redundant_read_file_count ?? 0;
    const fallbackPct = transcriptMeta?.redundant_read_file_pct ?? 0;
    return {
      window_minutes: windowMinutes,
      total_reads: 0,
      duplicate_hits: fallbackHits,
      consecutive_full_reads: 0,
      duplicate_rate_pct: fallbackPct,
      estimated_wasted_tokens: 0,
      top_files: [],
    };
  }

  const windowMs = windowMinutes * 60_000;
  const historyByFile = new Map<string, NormalizedReadEntry[]>();
  const statsByFile = new Map<
    string,
    {
      redacted: string;
      duplicate_hits: number;
      consecutive_full_reads: number;
      estimated_wasted_tokens: number;
    }
  >();

  let duplicateHits = 0;
  let consecutiveFullReads = 0;
  let totalWastedTokens = 0;

  for (const ev of readEvents) {
    const key = normalizePathKey(ev.path);
    const hasStart = typeof ev.startLine === "number" && Number.isFinite(ev.startLine);
    const hasEnd = typeof ev.endLine === "number" && Number.isFinite(ev.endLine);
    const isFull = !hasStart && !hasEnd;
    let start = hasStart ? Math.max(1, Math.floor(ev.startLine as number)) : 1;
    let end = hasEnd ? Math.max(1, Math.floor(ev.endLine as number)) : Number.POSITIVE_INFINITY;
    if (end < start) {
      const tmp = start;
      start = end;
      end = tmp;
    }

    const estTokens = estimateReadTokens(start, end, isFull, ev.estimatedTokens);
    const history = historyByFile.get(key) ?? [];

    let covered = false;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const prior = history[i];
      if (!prior) {
        continue;
      }
      if (
        typeof ev.ts === "number" &&
        Number.isFinite(ev.ts) &&
        typeof prior.ts === "number" &&
        Number.isFinite(prior.ts)
      ) {
        const delta = ev.ts - prior.ts;
        if (delta < 0 || delta > windowMs) {
          continue;
        }
      }
      if (prior.start <= start && prior.end >= end) {
        covered = true;
        break;
      }
    }

    let isConsecutiveFull = false;
    if (isFull && history.length > 0) {
      const prev = history[history.length - 1];
      if (prev && prev.isFull) {
        const withinWindow =
          typeof ev.ts === "number" &&
          Number.isFinite(ev.ts) &&
          typeof prev.ts === "number" &&
          Number.isFinite(prev.ts)
            ? ev.ts - prev.ts >= 0 && ev.ts - prev.ts <= windowMs
            : true;
        if (withinWindow) {
          isConsecutiveFull = true;
        }
      }
    }

    if (covered || isConsecutiveFull) {
      const existing = statsByFile.get(key) ?? {
        redacted: redactFilePath(ev.path),
        duplicate_hits: 0,
        consecutive_full_reads: 0,
        estimated_wasted_tokens: 0,
      };
      if (covered) {
        duplicateHits += 1;
        totalWastedTokens += estTokens;
        existing.duplicate_hits += 1;
        existing.estimated_wasted_tokens += estTokens;
      }
      if (isConsecutiveFull) {
        consecutiveFullReads += 1;
        existing.consecutive_full_reads += 1;
      }
      statsByFile.set(key, existing);
    }

    history.push({ ts: ev.ts, start, end, isFull, estimatedTokens: estTokens });
    historyByFile.set(key, history);
  }

  const topFiles: DuplicateReadTopFile[] = [...statsByFile.values()]
    .filter((item) => item.duplicate_hits > 0 || item.consecutive_full_reads > 0)
    .sort(
      (a, b) =>
        b.duplicate_hits - a.duplicate_hits ||
        b.estimated_wasted_tokens - a.estimated_wasted_tokens ||
        b.consecutive_full_reads - a.consecutive_full_reads,
    )
    .slice(0, 5)
    .map((item) => ({
      file: item.redacted,
      duplicate_hits: item.duplicate_hits,
      consecutive_full_reads: item.consecutive_full_reads,
      estimated_wasted_tokens: item.estimated_wasted_tokens,
    }));

  return {
    window_minutes: windowMinutes,
    total_reads: readEvents.length,
    duplicate_hits: duplicateHits,
    consecutive_full_reads: consecutiveFullReads,
    duplicate_rate_pct: pct(duplicateHits, readEvents.length),
    estimated_wasted_tokens: totalWastedTokens,
    top_files: topFiles,
  };
}

function finalizeStreakStats(
  totalRun: number,
  serialRun: number,
  maxRunStreak: number,
  totalRead: number,
  serialRead: number,
  maxReadStreak: number,
): SerialFragmentCallsReport {
  return {
    total_run_commands: totalRun,
    serial_run_commands: serialRun,
    serial_run_command_ratio_pct: pct(serialRun, totalRun),
    max_run_command_streak: maxRunStreak,
    total_read_files: totalRead,
    serial_read_files: serialRead,
    serial_read_file_ratio_pct: pct(serialRead, totalRead),
    max_read_file_streak: maxReadStreak,
    combined_serial_ratio_pct: pct(serialRun + serialRead, totalRun + totalRead),
    max_streak: Math.max(maxRunStreak, maxReadStreak),
  };
}

function updateStreak(
  current: number,
  state: { serial: number; maxStreak: number },
): number {
  const next = current + 1;
  if (next > state.maxStreak) {
    state.maxStreak = next;
  }
  return next;
}

function flushStreak(
  current: number,
  state: { serial: number; maxStreak: number },
): number {
  if (current >= 2) {
    state.serial += current;
  }
  return 0;
}

function analyzeSerialFragmentCalls(
  toolCalls: ToolCallEvent[] | undefined,
  serialCounts: SerialFragmentCounts | undefined,
): SerialFragmentCallsReport {
  if (!toolCalls || toolCalls.length === 0) {
    if (!serialCounts) {
      return finalizeStreakStats(0, 0, 0, 0, 0, 0);
    }
    return finalizeStreakStats(
      serialCounts.totalRunCommands ?? 0,
      serialCounts.serialRunCommands ?? 0,
      serialCounts.maxRunCommandStreak ?? 0,
      serialCounts.totalReadFiles ?? 0,
      serialCounts.serialReadFiles ?? 0,
      serialCounts.maxReadFileStreak ?? 0,
    );
  }

  let totalRun = 0;
  let totalRead = 0;
  const runState = { serial: 0, maxStreak: 0 };
  const readState = { serial: 0, maxStreak: 0 };

  const allHaveTurn = toolCalls.every((c) => typeof c.turn === "number" && Number.isFinite(c.turn));
  if (allHaveTurn) {
    const byTurn = new Map<number, ToolCallEvent[]>();
    for (const call of toolCalls) {
      const turn = call.turn as number;
      const bucket = byTurn.get(turn) ?? [];
      bucket.push(call);
      byTurn.set(turn, bucket);
    }
    const orderedTurns = [...byTurn.keys()].sort((a, b) => a - b);
    let runStreak = 0;
    let readStreak = 0;

    for (const turn of orderedTurns) {
      const bucket = byTurn.get(turn) ?? [];
      const runInTurn = bucket.filter((c) => RUN_COMMAND_NAMES.has(c.tool.toLowerCase()));
      const readInTurn = bucket.filter((c) => READ_TOOL_NAMES.has(c.tool.toLowerCase()));
      const hasBatchRun =
        bucket.some((c) => BATCH_RUN_NAMES.has(c.tool.toLowerCase())) ||
        runInTurn.some((c) => c.isBatch === true);
      const hasBatchRead =
        bucket.some((c) => BATCH_READ_NAMES.has(c.tool.toLowerCase())) ||
        readInTurn.some((c) => c.isBatch === true);

      totalRun += runInTurn.length;
      totalRead += readInTurn.length;

      if (runInTurn.length === 1 && !hasBatchRun) {
        runStreak = updateStreak(runStreak, runState);
      } else {
        runStreak = flushStreak(runStreak, runState);
      }

      if (readInTurn.length === 1 && !hasBatchRead) {
        readStreak = updateStreak(readStreak, readState);
      } else {
        readStreak = flushStreak(readStreak, readState);
      }
    }

    flushStreak(runStreak, runState);
    flushStreak(readStreak, readState);
    return finalizeStreakStats(
      totalRun,
      runState.serial,
      runState.maxStreak,
      totalRead,
      readState.serial,
      readState.maxStreak,
    );
  }

  let runStreak = 0;
  let readStreak = 0;

  for (const call of toolCalls) {
    const tool = call.tool.toLowerCase();
    if (RUN_COMMAND_NAMES.has(tool)) {
      totalRun += 1;
      if (call.isBatch) {
        runStreak = flushStreak(runStreak, runState);
      } else {
        runStreak = updateStreak(runStreak, runState);
        readStreak = flushStreak(readStreak, readState);
      }
    } else if (READ_TOOL_NAMES.has(tool)) {
      totalRead += 1;
      if (call.isBatch) {
        readStreak = flushStreak(readStreak, readState);
      } else {
        readStreak = updateStreak(readStreak, readState);
        runStreak = flushStreak(runStreak, runState);
      }
    } else {
      runStreak = flushStreak(runStreak, runState);
      readStreak = flushStreak(readStreak, readState);
    }
  }

  flushStreak(runStreak, runState);
  flushStreak(readStreak, readState);
  return finalizeStreakStats(
    totalRun,
    runState.serial,
    runState.maxStreak,
    totalRead,
    readState.serial,
    readState.maxStreak,
  );
}

function extractCommandText(call: ToolCallEvent): string {
  if (typeof call.command === "string") {
    return call.command;
  }
  const args = call.args;
  if (!args) {
    return "";
  }
  for (const key of ["CommandLine", "command", "cmd"]) {
    const value = args[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return "";
}

function hasCompactFlag(call: ToolCallEvent): boolean {
  const cmd = extractCommandText(call);
  if (cmd && COMPACT_FLAG_RE.test(cmd)) {
    return true;
  }
  const args = call.args;
  if (args) {
    if (args.compact === true || args.quiet === true) {
      return true;
    }
    if (typeof args.outputMode === "string" && args.outputMode.toLowerCase() === "compact") {
      return true;
    }
  }
  return false;
}

function analyzeNoisyCommands(
  toolCalls: ToolCallEvent[] | undefined,
  byteThreshold: number,
): NoisyCommandsReport {
  if (!toolCalls || toolCalls.length === 0) {
    return {
      byte_threshold: byteThreshold,
      total_commands: 0,
      noisy_count: 0,
      noisy_ratio_pct: 0,
      total_noisy_bytes: 0,
      estimated_wasted_tokens: 0,
    };
  }

  let totalCommands = 0;
  let noisyCount = 0;
  let totalNoisyBytes = 0;
  let wastedTokens = 0;

  for (const call of toolCalls) {
    if (!RUN_COMMAND_NAMES.has(call.tool.toLowerCase())) {
      continue;
    }
    totalCommands += 1;
    const bytes = typeof call.outputBytes === "number" && Number.isFinite(call.outputBytes)
      ? Math.max(0, call.outputBytes)
      : 0;
    if (bytes >= byteThreshold && !hasCompactFlag(call)) {
      noisyCount += 1;
      totalNoisyBytes += bytes;
      if (typeof call.estimatedTokens === "number" && Number.isFinite(call.estimatedTokens)) {
        wastedTokens += Math.max(0, Math.round(call.estimatedTokens));
      } else {
        const baselineBytes = Math.min(bytes, 2048);
        wastedTokens += Math.round((bytes - baselineBytes) / 4);
      }
    }
  }

  return {
    byte_threshold: byteThreshold,
    total_commands: totalCommands,
    noisy_count: noisyCount,
    noisy_ratio_pct: pct(noisyCount, totalCommands),
    total_noisy_bytes: totalNoisyBytes,
    estimated_wasted_tokens: wastedTokens,
  };
}

function getCallAction(call: ToolCallEvent): string {
  if (typeof call.action === "string" && call.action.trim()) {
    return call.action.trim().toLowerCase();
  }
  const raw = call.args?.Action ?? call.args?.action;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function isStatusPollingEvent(call: ToolCallEvent): boolean {
  const tool = call.tool.toLowerCase();
  if (ALWAYS_POLLING_TOOLS.has(tool)) {
    return true;
  }
  if (ACTION_POLLING_TOOLS.has(tool)) {
    return POLLING_ACTIONS.has(getCallAction(call));
  }
  if (tool.startsWith("poll_") || tool.endsWith("_status") || STATUS_LIST_TOOL_RE.test(tool)) {
    return true;
  }
  return false;
}

function getPollingDedupKey(call: ToolCallEvent): string {
  const toolKey = call.tool.toLowerCase();
  const parts: string[] = [toolKey];
  if (call.args && typeof call.args === "object") {
    const keys = Object.keys(call.args).sort();
    const entries: string[] = [];
    for (const k of keys) {
      const v = call.args[k];
      if (v === undefined) continue;
      if (k === "action" || k === "Action") continue;
      entries.push(`${k}:${JSON.stringify(v)}`);
    }
    if (entries.length > 0) {
      parts.push(`args=${entries.join(",")}`);
    }
  }
  return parts.join("|");
}

function analyzeMcpPollingStorm(
  toolCalls: ToolCallEvent[] | undefined,
  windowSeconds: number,
  transcriptMeta?: TranscriptStructuralMeta | null,
): McpPollingStormReport {
  if (!toolCalls || toolCalls.length === 0) {
    const dupCount = transcriptMeta?.polling_dup_count ?? 0;
    const maxStreak = transcriptMeta?.polling_streak_max ?? 0;
    return {
      window_seconds: windowSeconds,
      total_polling_calls: transcriptMeta?.polling_sequence_count ?? 0,
      repeat_hits: dupCount,
      max_streak: maxStreak,
      storm_detected: Boolean(transcriptMeta?.polling_loop_detected) || dupCount >= 2 || maxStreak >= 3,
      polling_tools: (transcriptMeta?.polling_tools ?? []).slice(0, 10),
      estimated_wasted_tokens: transcriptMeta?.polling_wasted_tokens ?? 0,
    };
  }

  const windowMs = windowSeconds * 1000;
  const lastSeenByTool = new Map<string, number | undefined>();
  const toolsSeen = new Set<string>();

  let totalPollingCalls = 0;
  let repeatHits = 0;
  let currentStreak = 0;
  let maxStreak = 0;
  let wastedTokens = 0;

  for (const call of toolCalls) {
    if (!isStatusPollingEvent(call)) {
      currentStreak = 0;
      continue;
    }

    const toolKey = call.tool.toLowerCase();
    const dedupKey = getPollingDedupKey(call);
    totalPollingCalls += 1;
    toolsSeen.add(toolKey);
    currentStreak += 1;
    if (currentStreak > maxStreak) {
      maxStreak = currentStreak;
    }

    if (lastSeenByTool.has(dedupKey)) {
      const prevTs = lastSeenByTool.get(dedupKey);
      const withinWindow =
        typeof call.ts === "number" &&
        Number.isFinite(call.ts) &&
        typeof prevTs === "number" &&
        Number.isFinite(prevTs)
          ? call.ts - prevTs >= 0 && call.ts - prevTs <= windowMs
          : true;
      if (withinWindow) {
        repeatHits += 1;
        if (typeof call.estimatedTokens === "number" && Number.isFinite(call.estimatedTokens)) {
          wastedTokens += Math.max(0, Math.round(call.estimatedTokens));
        }
      }
    }
    lastSeenByTool.set(dedupKey, call.ts);
  }

  return {
    window_seconds: windowSeconds,
    total_polling_calls: totalPollingCalls,
    repeat_hits: repeatHits,
    max_streak: maxStreak,
    storm_detected: repeatHits >= 2 || maxStreak >= 3,
    polling_tools: [...toolsSeen].sort().slice(0, 10),
    estimated_wasted_tokens: wastedTokens,
  };
}

function isLightweightSubagentEvent(ev: SubagentRoutingEvent): boolean {
  if (ev.isLightweight === true || ev.isReadOnly === true) {
    return true;
  }
  const text = `${ev.taskType ?? ""} ${ev.description ?? ""}`.trim();
  return text.length > 0 && LIGHTWEIGHT_TASK_RE.test(text);
}

function analyzeSubagentRoutingMismatch(
  events: SubagentRoutingEvent[] | undefined,
): SubagentRoutingMismatchReport {
  if (!events || events.length === 0) {
    return {
      total_subagent_calls: 0,
      lightweight_calls: 0,
      mismatched_calls: 0,
      mismatch_ratio_pct: 0,
      inherit_count: 0,
      heavy_model_count: 0,
      heavy_models: [],
    };
  }

  let lightweightCalls = 0;
  let mismatchedCalls = 0;
  let inheritCount = 0;
  let heavyModelCount = 0;
  const heavyModels = new Set<string>();

  for (const ev of events) {
    if (!isLightweightSubagentEvent(ev)) {
      continue;
    }
    lightweightCalls += 1;
    const requested = (ev.requestedModel ?? "").trim();
    const routed = (ev.routedModel ?? "").trim();
    const effective = routed || requested;
    const isInherit = /^inherit$/i.test(effective) || /^inherit$/i.test(requested);
    const isHeavy = HEAVY_MODEL_RE.test(effective);

    if (isInherit || isHeavy) {
      mismatchedCalls += 1;
      if (isInherit) {
        inheritCount += 1;
      }
      if (isHeavy) {
        heavyModelCount += 1;
        heavyModels.add(effective);
      }
    }
  }

  return {
    total_subagent_calls: events.length,
    lightweight_calls: lightweightCalls,
    mismatched_calls: mismatchedCalls,
    mismatch_ratio_pct: pct(mismatchedCalls, lightweightCalls),
    inherit_count: inheritCount,
    heavy_model_count: heavyModelCount,
    heavy_models: [...heavyModels].sort().slice(0, 10),
  };
}

/**
 * Pure offline analyzer for tool efficiency, interval duplicate reads,
 * serial fragment calls, noisy commands, MCP polling storms, and subagent routing mismatches.
 * Zero side effects, zero network calls, zero raw private path leakage.
 */
export function analyzeToolEfficiency(
  input?: ToolEfficiencyInput,
  options?: ToolEfficiencyOptions,
): ToolEfficiencyReport {
  const duplicateReadWindowMinutes =
    typeof options?.duplicateReadWindowMinutes === "number" && options.duplicateReadWindowMinutes > 0
      ? options.duplicateReadWindowMinutes
      : DEFAULT_DUP_READ_WINDOW_MINUTES;
  const pollingWindowSeconds =
    typeof options?.pollingWindowSeconds === "number" && options.pollingWindowSeconds > 0
      ? options.pollingWindowSeconds
      : DEFAULT_POLLING_WINDOW_SECONDS;
  const noisyCommandByteThreshold =
    typeof options?.noisyCommandByteThreshold === "number" && options.noisyCommandByteThreshold > 0
      ? options.noisyCommandByteThreshold
      : DEFAULT_NOISY_BYTE_THRESHOLD;

  return {
    interval_duplicate_reads: analyzeIntervalDuplicateReads(
      input?.readEvents,
      duplicateReadWindowMinutes,
      input?.transcriptMeta,
    ),
    serial_fragment_calls: analyzeSerialFragmentCalls(
      input?.toolCalls,
      input?.serialCounts,
    ),
    noisy_commands: analyzeNoisyCommands(
      input?.toolCalls,
      noisyCommandByteThreshold,
    ),
    mcp_polling_storm: analyzeMcpPollingStorm(
      input?.toolCalls,
      pollingWindowSeconds,
      input?.transcriptMeta,
    ),
    subagent_routing_mismatch: analyzeSubagentRoutingMismatch(input?.subagentEvents),
  };
}

/**
 * Convert a structured ToolEfficiencyReport into localized SavingRecommendation entries.
 */
export function buildToolEfficiencyRecommendations(
  report: ToolEfficiencyReport,
  locale: SupportedLocale = "en",
): SavingRecommendation[] {
  const recs: SavingRecommendation[] = [];

  const dup = report.interval_duplicate_reads;
  if (dup.duplicate_hits >= 2 || dup.consecutive_full_reads >= 2) {
    const fileList = dup.top_files.map((f) => f.file).join(", ");
    const fileSuffix = fileList
      ? locale === "zh"
        ? `；高频文件：${fileList}`
        : `; top files: ${fileList}`
      : "";
    recs.push({
      id: "interval_duplicate_read",
      severity: dup.duplicate_hits >= 5 || dup.estimated_wasted_tokens >= 10_000 ? "high" : "medium",
      category: "interval_duplicate_read",
      title:
        locale === "zh"
          ? `检测到 ${dup.duplicate_hits} 次区间包含型重复读文件`
          : `Detected ${dup.duplicate_hits} interval-covered duplicate file read(s)`,
      evidence:
        locale === "zh"
          ? `在 ${dup.window_minutes} 分钟窗口内发生 ${dup.duplicate_hits} 次重复区间读取（占比 ${dup.duplicate_rate_pct}%）、${dup.consecutive_full_reads} 次连续全读，估算浪费 ${dup.estimated_wasted_tokens.toLocaleString()} tokens${fileSuffix}。`
          : `Within a ${dup.window_minutes}m window, ${dup.duplicate_hits} read(s) (${dup.duplicate_rate_pct}%) were covered by prior broader/full reads, with ${dup.consecutive_full_reads} consecutive full read(s) (~${dup.estimated_wasted_tokens.toLocaleString()} wasted tokens)${fileSuffix}.`,
      action:
        locale === "zh"
          ? "优先复用上下文中已读取的行号片段；仅对改动区域做局部重读，避免短时间窗口内重复全量读取同一文件。"
          : "Reuse line slices already loaded in context and re-read only modified ranges instead of repeating full-file reads within the same window.",
      estimated_savings_pct: "10–25% input tokens",
    });
  }

  const serial = report.serial_fragment_calls;
  if (serial.max_streak >= 3 || (serial.combined_serial_ratio_pct >= 50 && serial.serial_run_commands + serial.serial_read_files >= 4)) {
    recs.push({
      id: "serial_fragment_calls",
      severity: serial.max_streak >= 5 ? "high" : "medium",
      category: "serial_fragment_calls",
      title:
        locale === "zh"
          ? `串行碎调用偏高（最长连击 ${serial.max_streak} 次）`
          : `High serial fragment call ratio (max streak: ${serial.max_streak})`,
      evidence:
        locale === "zh"
          ? `单次未批处理 run_command 占比 ${serial.serial_run_command_ratio_pct}%（${serial.serial_run_commands}/${serial.total_run_commands}，最长连击 ${serial.max_run_command_streak}），read_file 占比 ${serial.serial_read_file_ratio_pct}%（${serial.serial_read_files}/${serial.total_read_files}，最长连击 ${serial.max_read_file_streak}）。`
          : `Unbatched single run_command ratio is ${serial.serial_run_command_ratio_pct}% (${serial.serial_run_commands}/${serial.total_run_commands}, max streak ${serial.max_run_command_streak}); read_file is ${serial.serial_read_file_ratio_pct}% (${serial.serial_read_files}/${serial.total_read_files}, max streak ${serial.max_read_file_streak}).`,
      action:
        locale === "zh"
          ? "将独立命令合并为单条命令（如用 && / ; 连接）或并发批处理调用，并在同一轮并行读取多个已知行号区间，减少往返轮次与前缀重放。"
          : "Combine independent shell commands (e.g. with && / ;) or batch them concurrently, and issue parallel ranged read_file calls in a single turn to avoid repeated prefix replays.",
      estimated_savings_pct: "15–30% turn overhead",
    });
  }

  const noisy = report.noisy_commands;
  if (noisy.noisy_count >= 1 && (noisy.noisy_ratio_pct >= 25 || noisy.total_noisy_bytes >= 32_768)) {
    recs.push({
      id: "noisy_command_bloat",
      severity: noisy.total_noisy_bytes >= 65_536 || noisy.noisy_count >= 4 ? "high" : "medium",
      category: "noisy_command_bloat",
      title:
        locale === "zh"
          ? `检测到 ${noisy.noisy_count} 次高噪声无紧凑标志命令（≥${Math.round(noisy.byte_threshold / 1024)}KB）`
          : `Detected ${noisy.noisy_count} noisy uncompacted command(s) (≥${Math.round(noisy.byte_threshold / 1024)}KB)`,
      evidence:
        locale === "zh"
          ? `${noisy.noisy_count}/${noisy.total_commands} 次 run_command（占比 ${noisy.noisy_ratio_pct}%）缺少紧凑输出标志（--stat/--quiet/--short/head/tail/compact），累计输出 ${noisy.total_noisy_bytes.toLocaleString()} bytes，估算浪费 ${noisy.estimated_wasted_tokens.toLocaleString()} tokens。`
          : `${noisy.noisy_count}/${noisy.total_commands} run_command call(s) (${noisy.noisy_ratio_pct}%) lacked compact flags (--stat/--quiet/--short/head/tail/compact), emitting ${noisy.total_noisy_bytes.toLocaleString()} bytes (~${noisy.estimated_wasted_tokens.toLocaleString()} wasted tokens).`,
      action:
        locale === "zh"
          ? "为 git diff/log、构建与测试命令附加 --stat、--quiet、--short、head/tail 或 compact 输出模式，控制回传上下文体积。"
          : "Add --stat, --quiet, --short, head/tail, or compact output mode to git/build/test commands to keep tool payloads lean.",
      estimated_savings_pct: "15–35% tool payload tokens",
    });
  }

  const poll = report.mcp_polling_storm;
  if (poll.storm_detected) {
    const toolsText = poll.polling_tools.join(", ");
    recs.push({
      id: "mcp_polling_storm",
      severity: poll.repeat_hits >= 5 || poll.max_streak >= 5 ? "high" : "medium",
      category: "mcp_polling_storm",
      title:
        locale === "zh"
          ? `检测到 MCP 状态轮询风暴（重复 ${poll.repeat_hits} 次，最长连击 ${poll.max_streak}）`
          : `MCP status polling storm detected (${poll.repeat_hits} repeat(s), max streak ${poll.max_streak})`,
      evidence:
        locale === "zh"
          ? `在 ${poll.window_seconds}s 短窗口内共触发 ${poll.total_polling_calls} 次状态查询（重复 ${poll.repeat_hits} 次，最长连击 ${poll.max_streak}）${toolsText ? `，涉及工具：${toolsText}` : ""}。`
          : `Recorded ${poll.total_polling_calls} status polling call(s) (${poll.repeat_hits} repeat(s), max streak ${poll.max_streak}) within a ${poll.window_seconds}s window${toolsText ? ` across: ${toolsText}` : ""}.`,
      action:
        locale === "zh"
          ? "改用事件唤醒/回调通知（Reactive Wakeup），避免在短窗口内连续调用 manage_task(status/list)、poll_*、*_status 或 list_*。"
          : "Switch to event-driven / reactive wakeup notifications instead of repeatedly calling manage_task(status/list), poll_*, *_status, or list_* inside a short window.",
      estimated_savings_pct: "20–40% polling overhead",
      ...(poll.estimated_wasted_tokens > 0 ? { polling_wasted_tokens: poll.estimated_wasted_tokens } : {}),
    });
  }

  const routing = report.subagent_routing_mismatch;
  if (routing.mismatched_calls >= 1) {
    const modelsSuffix = routing.heavy_models.length > 0
      ? locale === "zh"
        ? `（涉及重模型：${routing.heavy_models.join(", ")}）`
        : ` (heavy model(s): ${routing.heavy_models.join(", ")})`
      : "";
    recs.push({
      id: "subagent_routing_mismatch_tool_audit",
      severity: routing.mismatch_ratio_pct >= 50 || routing.mismatched_calls >= 3 ? "high" : "medium",
      category: "subagent_model_routing_mismatch",
      title:
        locale === "zh"
          ? `轻量/机械子代理误用 inherit 或重模型（${routing.mismatched_calls}/${routing.lightweight_calls}）`
          : `Lightweight/mechanical subagents routed to inherit or heavy models (${routing.mismatched_calls}/${routing.lightweight_calls})`,
      evidence:
        locale === "zh"
          ? `${routing.mismatched_calls}/${routing.lightweight_calls} 个轻量/机械子代理任务（占比 ${routing.mismatch_ratio_pct}%）使用了 inherit（${routing.inherit_count} 次）或重型模型（${routing.heavy_model_count} 次）${modelsSuffix}。`
          : `${routing.mismatched_calls}/${routing.lightweight_calls} lightweight/mechanical subagent task(s) (${routing.mismatch_ratio_pct}%) used inherit (${routing.inherit_count}) or heavy models (${routing.heavy_model_count})${modelsSuffix}.`,
      action:
        locale === "zh"
          ? "为只读探索、图片摘要、检索、单测等轻量/机械任务显式指定轻量化模型，避免默认 inherit 或误用 neon/carbon/pro/ultra/opus。"
          : "Explicitly route read-only exploration, image summaries, search, and unit-test subagents to lightweight models instead of inherit or neon/carbon/pro/ultra/opus.",
      estimated_savings_pct: "40–70% on misrouted subagents",
    });
  }

  return recs;
}
