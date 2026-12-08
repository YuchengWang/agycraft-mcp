import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  getAgyBrainDir,
  getAgyHistoryPath,
  isBrainScanDisabledValue,
} from "../paths.js";
import {
  type UsageRecord,
  getOrCreateLocalSalt,
  hashProjectPath,
  sanitizeSubagentType,
  sanitizeUsagePayload,
} from "../privacy.js";
import {
  type CliLogAuthEvent,
  resolveAuthModeFromCliLogs,
} from "./cli-log.js";
import type { AuthMode, RequestedModelTier, SessionKind } from "../types.js";

/**
 * Pure structural metadata extracted from an AGY transcript.jsonl.
 * PRIVACY RED LINE: NEVER reads, stores, or returns prompt text, assistant text,
 * tool arguments, file paths, or code snippets. Only counts structural events.
 */
export interface TranscriptStructuralMeta {
  total_steps: number;
  user_turns: number;
  assistant_turns: number;
  tool_call_count: number;
  tool_error_count: number;
  max_consecutive_tool_failures: number;
  consecutive_failure_tool_type: string | null;
  has_compact_event: boolean;
  steps_since_last_compact: number;
  loop_detected: boolean;
  redundant_read_file_count?: number;
  redundant_read_file_pct?: number;
  polling_dup_count?: number;
  polling_dup_rate_pct?: number;
  polling_loop_detected?: boolean;
  polling_sequence_count?: number;
  polling_streak_max?: number;
  polling_tools?: string[];
  polling_wasted_tokens?: number;
  polling_peak_context_tokens?: number;
  polling_waste_pct?: number;
  session_total_tokens?: number;
  peak_input_tokens?: number;
  latest_input_tokens?: number;
  large_tool_payload_count?: number;
  large_tool_payload_bytes?: number;
  large_tool_payload_amplified_bytes?: number;
  image_block_count?: number;
  estimated_image_bytes?: number;
  image_amplified_bytes?: number;
}

const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,48}$/;
const READ_FILE_TOOLS = new Set(["read_file", "view_file"]);
const WRITE_EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "mcp_agy-fast_fast_apply_edits",
]);
const ACTION_POLLING_TOOLS = new Set(["manage_task", "manage_subagents"]);
const POLLING_ACTIONS = new Set(["status", "list"]);
const ALWAYS_POLLING_TOOLS = new Set([
  "read_board",
  "list_tasks",
  "get_task_status",
  "check_task_status",
  "command_status",
]);

function unwrapStringArg(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function isPollingToolCall(toolName: string, parsedArgs: unknown): boolean {
  if (ALWAYS_POLLING_TOOLS.has(toolName)) {
    return true;
  }
  if (ACTION_POLLING_TOOLS.has(toolName)) {
    if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
      return false;
    }
    const obj = parsedArgs as Record<string, unknown>;
    const action = unwrapStringArg(obj.Action ?? obj.action).toLowerCase();
    return POLLING_ACTIONS.has(action);
  }
  return false;
}

function hashOpaqueValue(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function stableSerialize(val: unknown): string {
  if (val === null || val === undefined) {
    return "null";
  }
  if (typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(",")}}`;
}

function parseMaybeJsonArgs(raw: unknown): unknown {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
  }
  return raw ?? null;
}

function extractFilePathsFromArgs(args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return [];
  }
  const obj = args as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of [
    "Path",
    "path",
    "file_path",
    "AbsolutePath",
    "target_file",
    "TargetFile",
    "file",
  ]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  if (Array.isArray(obj.edits)) {
    for (const item of obj.edits) {
      if (item && typeof item === "object") {
        const itemObj = item as Record<string, unknown>;
        const p = itemObj.path ?? itemObj.file_path ?? itemObj.Path;
        if (typeof p === "string" && p.trim().length > 0) {
          paths.push(p.trim());
        }
      }
    }
  }
  return paths;
}

const LARGE_TOOL_PAYLOAD_THRESHOLD_BYTES = 20 * 1024;
const DEFAULT_IMAGE_BLOCK_BYTES = 100_000;
const SCREENSHOT_TOOL_RE = /(take_screenshot|get_desktop_state|screenshot)/i;

function estimateValueBytes(val: unknown): number {
  if (typeof val === "string") {
    return Buffer.byteLength(val, "utf8");
  }
  if (val && typeof val === "object") {
    try {
      return Buffer.byteLength(JSON.stringify(val), "utf8");
    } catch {
      return 0;
    }
  }
  return 0;
}

function extractImageBlockStatsFromRecord(
  parsed: Record<string, unknown>,
  toolNames: string[],
): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;

  const scanArray = (raw: unknown) => {
    if (!Array.isArray(raw)) {
      return;
    }
    for (const item of raw) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const b = item as Record<string, unknown>;
      const typeStr = typeof b.type === "string" ? b.type.toLowerCase() : "";
      if (typeStr === "image" || typeStr === "image_url") {
        count += 1;
        const src =
          b.source && typeof b.source === "object"
            ? (b.source as Record<string, unknown>)
            : null;
        const imgUrl =
          b.image_url && typeof b.image_url === "object"
            ? (b.image_url as Record<string, unknown>)
            : null;
        if (src && typeof src.data === "string") {
          bytes += src.data.length;
        } else if (
          imgUrl &&
          typeof imgUrl.url === "string" &&
          imgUrl.url.startsWith("data:image/")
        ) {
          bytes += imgUrl.url.length;
        } else {
          bytes += DEFAULT_IMAGE_BLOCK_BYTES;
        }
      } else {
        const inline =
          (b.inlineData && typeof b.inlineData === "object"
            ? (b.inlineData as Record<string, unknown>)
            : null) ??
          (b.inline_data && typeof b.inline_data === "object"
            ? (b.inline_data as Record<string, unknown>)
            : null);
        if (inline) {
          const mime =
            typeof inline.mimeType === "string"
              ? inline.mimeType
              : typeof inline.mime_type === "string"
                ? inline.mime_type
                : "";
          if (mime.startsWith("image/") || typeof inline.data === "string") {
            count += 1;
            bytes +=
              typeof inline.data === "string"
                ? inline.data.length
                : DEFAULT_IMAGE_BLOCK_BYTES;
          }
        }
      }
    }
  };

  scanArray(parsed.content);
  scanArray(parsed.parts);
  if (parsed.message && typeof parsed.message === "object") {
    const msg = parsed.message as Record<string, unknown>;
    scanArray(msg.content);
    scanArray(msg.parts);
  }

  if (count === 0 && toolNames.some((t) => SCREENSHOT_TOOL_RE.test(t))) {
    count += 1;
    bytes += 150_000;
  }

  return { count, bytes };
}

function sanitizeToolCategory(raw: unknown): string {
  if (typeof raw !== "string") {
    return "unknown_tool";
  }
  const trimmed = raw.trim();
  if (SAFE_TOOL_NAME_RE.test(trimmed)) {
    return trimmed;
  }
  return "unknown_tool";
}

/**
 * Parses a transcript.jsonl file strictly for structural counters.
 * Never accesses or retains message content/text/arguments/paths.
 */
export async function analyzeTranscriptStructure(
  transcriptPath: string,
  loopThreshold = 4,
): Promise<TranscriptStructuralMeta> {
  let rawText: string;
  try {
    rawText = await readFile(transcriptPath, "utf8");
  } catch {
    return emptyTranscriptMeta();
  }
  return parseTranscriptLines(rawText.split("\n"), loopThreshold);
}

export function parseTranscriptLines(
  lines: string[],
  loopThreshold = 4,
): TranscriptStructuralMeta {
  let totalSteps = 0;
  let userTurns = 0;
  let assistantTurns = 0;
  let toolCallCount = 0;
  let toolErrorCount = 0;
  let hasCompactEvent = false;
  let stepsSinceLastCompact = 0;

  let currentStreak = 0;
  let currentStreakTool: string | null = null;
  let maxConsecutiveFailures = 0;
  let maxFailureTool: string | null = null;

  const seenReadFileHashes = new Set<string>();
  const seenToolCallHashes = new Set<string>();
  let readFileCount = 0;
  let redundantReadFileCount = 0;
  let pollingDupCount = 0;
  let peakInputTokens = 0;
  let latestInputTokens = 0;
  let sessionTotalTokens = 0;
  let pendingPollingReset = false;
  let largeToolPayloadCount = 0;
  let largeToolPayloadBytes = 0;
  let activeLargePayloadBytes = 0;
  let largeToolPayloadAmplifiedBytes = 0;
  let imageBlockCount = 0;
  let estimatedImageBytes = 0;
  let activeImageBytes = 0;
  let imageAmplifiedBytes = 0;

  interface ToolTurnEvent {
    isPolling: boolean;
    pollingTools: string[];
    stepTotalInput: number;
    stepTokens: number;
    resetStreakBefore: boolean;
  }
  const toolTurnEvents: ToolTurnEvent[] = [];

  const trackToolRedundancy = (
    toolName: string,
    rawArgs: unknown,
  ): { isPollingPrimitive: boolean } => {
    const parsedArgs = parseMaybeJsonArgs(rawArgs);
    const sigHash = hashOpaqueValue(`${toolName}\0${stableSerialize(parsedArgs)}`);
    if (seenToolCallHashes.has(sigHash)) {
      pollingDupCount += 1;
    } else {
      seenToolCallHashes.add(sigHash);
    }

    if (READ_FILE_TOOLS.has(toolName)) {
      readFileCount += 1;
      const paths = extractFilePathsFromArgs(parsedArgs);
      if (paths.length > 0) {
        let anyRedundant = false;
        for (const p of paths) {
          const ph = hashOpaqueValue(p);
          if (seenReadFileHashes.has(ph)) {
            anyRedundant = true;
          } else {
            seenReadFileHashes.add(ph);
          }
        }
        if (anyRedundant) {
          redundantReadFileCount += 1;
        }
      }
    } else if (WRITE_EDIT_TOOLS.has(toolName)) {
      const paths = extractFilePathsFromArgs(parsedArgs);
      for (const p of paths) {
        seenReadFileHashes.delete(hashOpaqueValue(p));
      }
    }

    return { isPollingPrimitive: isPollingToolCall(toolName, parsedArgs) };
  };

  const isCompactTranscriptEvent = (
    eventType: string,
    source: string,
    content: unknown,
  ): boolean => {
    if (eventType === "compact" || eventType === "compaction") {
      return true;
    }
    if (eventType !== "checkpoint" || source !== "SYSTEM") {
      return false;
    }
    if (typeof content !== "string") {
      return false;
    }
    const head = content.slice(0, 256).toLowerCase();
    return (
      head.includes("resuming from a compaction") ||
      head.includes("<context_summary>")
    );
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    totalSteps += 1;
    stepsSinceLastCompact += 1;

    const role = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";
    const eventType =
      typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
    const source =
      typeof parsed.source === "string" ? parsed.source.toUpperCase() : "";

    const usageObj =
      parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
        ? (parsed.usage as Record<string, unknown>)
        : {};
    const stepInput = firstNonNegInt(
      parsed.input_tokens,
      usageObj.input_tokens,
      usageObj.prompt_tokens,
    );
    const stepCacheRead = firstNonNegInt(
      parsed.cache_read_tokens,
      usageObj.cache_read_tokens,
      usageObj.cached_content_token_count,
    );
    const stepOutput = firstNonNegInt(
      parsed.output_tokens,
      usageObj.output_tokens,
      usageObj.completion_tokens,
    );
    const stepTotalInput = stepInput + stepCacheRead;
    const stepTokens = stepTotalInput + stepOutput;
    sessionTotalTokens += stepTokens;
    if (stepTotalInput > 0) {
      latestInputTokens = stepTotalInput;
      if (stepTotalInput > peakInputTokens) {
        peakInputTokens = stepTotalInput;
      }
    }

    if (isCompactTranscriptEvent(eventType, source, parsed.content)) {
      hasCompactEvent = true;
      stepsSinceLastCompact = 0;
      seenReadFileHashes.clear();
      activeLargePayloadBytes = 0;
      activeImageBytes = 0;
      continue;
    }

    if (
      role === "user" ||
      eventType === "user_message" ||
      eventType === "user_input" ||
      source === "USER_EXPLICIT"
    ) {
      userTurns += 1;
      // Human intervention resets autonomous failure streak & polling streak
      currentStreak = 0;
      currentStreakTool = null;
      pendingPollingReset = true;
    } else if (
      role === "assistant" ||
      role === "model" ||
      eventType === "assistant_message" ||
      eventType === "planner_response"
    ) {
      assistantTurns += 1;
      largeToolPayloadAmplifiedBytes += activeLargePayloadBytes;
      imageAmplifiedBytes += activeImageBytes;
    }

    const lineToolNames: string[] = [];
    let turnHasToolCalls = false;
    const turnPollingTools: string[] = [];

    if (Array.isArray(parsed.tool_calls)) {
      toolCallCount += parsed.tool_calls.length;
      for (const tc of parsed.tool_calls) {
        if (!tc || typeof tc !== "object") {
          continue;
        }
        turnHasToolCalls = true;
        const tcObj = tc as Record<string, unknown>;
        const toolName = sanitizeToolCategory(tcObj.tool_name ?? tcObj.name);
        lineToolNames.push(toolName);
        const { isPollingPrimitive } = trackToolRedundancy(
          toolName,
          tcObj.arguments ?? tcObj.args ?? tcObj.input ?? tcObj.params,
        );
        if (isPollingPrimitive) {
          turnPollingTools.push(toolName);
        }
        const failed =
          tcObj.is_error === true ||
          tcObj.status === "error" ||
          tcObj.status === "failed" ||
          (typeof tcObj.exit_code === "number" && tcObj.exit_code !== 0);
        if (failed) {
          toolErrorCount += 1;
          if (currentStreakTool === toolName) {
            currentStreak += 1;
          } else {
            currentStreak = 1;
            currentStreakTool = toolName;
          }
          if (currentStreak > maxConsecutiveFailures) {
            maxConsecutiveFailures = currentStreak;
            maxFailureTool = toolName;
          }
        } else {
          currentStreak = 0;
          currentStreakTool = null;
        }
      }
    } else if (typeof parsed.tool_calls === "number" && Number.isFinite(parsed.tool_calls)) {
      const n = Math.max(0, Math.floor(parsed.tool_calls));
      toolCallCount += n;
      if (n > 0) {
        turnHasToolCalls = true;
      }
    }

    const isToolEvent =
      role === "tool" ||
      eventType === "tool_call" ||
      eventType === "tool_result" ||
      Boolean(parsed.tool_name);

    if (isToolEvent) {
      turnHasToolCalls = true;
      toolCallCount += 1;
      const toolName = sanitizeToolCategory(parsed.tool_name ?? parsed.name);
      lineToolNames.push(toolName);
      const { isPollingPrimitive } = trackToolRedundancy(
        toolName,
        parsed.arguments ?? parsed.args ?? parsed.input ?? parsed.params,
      );
      if (isPollingPrimitive) {
        turnPollingTools.push(toolName);
      }
      const failed =
        parsed.is_error === true ||
        parsed.status === "error" ||
        parsed.status === "failed" ||
        (typeof parsed.exit_code === "number" && parsed.exit_code !== 0);

      if (failed) {
        toolErrorCount += 1;
        if (currentStreakTool === toolName) {
          currentStreak += 1;
        } else {
          currentStreak = 1;
          currentStreakTool = toolName;
        }
        if (currentStreak > maxConsecutiveFailures) {
          maxConsecutiveFailures = currentStreak;
          maxFailureTool = toolName;
        }
      } else {
        currentStreak = 0;
        currentStreakTool = null;
      }
    }

    if (turnHasToolCalls) {
      toolTurnEvents.push({
        isPolling: turnPollingTools.length > 0,
        pollingTools: turnPollingTools,
        stepTotalInput,
        stepTokens,
        resetStreakBefore: pendingPollingReset,
      });
      pendingPollingReset = false;
    }

    // Track large tool payloads (>= 20KB) without retaining any content
    const isToolResultRow =
      role === "tool" ||
      eventType === "tool_result" ||
      eventType === "function_response";
    if (isToolResultRow) {
      const explicitBytes = firstNonNegInt(parsed.output_bytes, parsed.result_bytes);
      const payloadBytes =
        explicitBytes > 0
          ? explicitBytes
          : estimateValueBytes(
              parsed.output ?? parsed.result ?? parsed.content ?? parsed.response,
            );
      if (payloadBytes >= LARGE_TOOL_PAYLOAD_THRESHOLD_BYTES) {
        largeToolPayloadCount += 1;
        largeToolPayloadBytes += payloadBytes;
        activeLargePayloadBytes += payloadBytes;
      }
    } else if (role === "user" || eventType === "user") {
      const msgContent =
        parsed.message && typeof parsed.message === "object"
          ? (parsed.message as Record<string, unknown>).content
          : parsed.content;
      if (Array.isArray(msgContent)) {
        for (const item of msgContent) {
          if (!item || typeof item !== "object") continue;
          const b = item as Record<string, unknown>;
          if (b.type === "tool_result") {
            const payloadBytes = estimateValueBytes(b.content);
            if (payloadBytes >= LARGE_TOOL_PAYLOAD_THRESHOLD_BYTES) {
              largeToolPayloadCount += 1;
              largeToolPayloadBytes += payloadBytes;
              activeLargePayloadBytes += payloadBytes;
            }
          }
        }
      }
    }

    // Track multimodal/image blocks (metadata & byte estimates only, zero content access)
    const imgStats = extractImageBlockStatsFromRecord(parsed, lineToolNames);
    if (imgStats.count > 0) {
      imageBlockCount += imgStats.count;
      estimatedImageBytes += imgStats.bytes;
      activeImageBytes += imgStats.bytes;
    }
  }

  // Detect consecutive (>= 2) or sliding-window (>= 3 within 5 tool-bearing turns) polling_loop
  const inPollingSequence = new Array<boolean>(toolTurnEvents.length).fill(false);
  let currentPollingStreak = 0;
  let pollingStreakMax = 0;
  let streakStartIdx = 0;

  for (let i = 0; i < toolTurnEvents.length; i++) {
    const ev = toolTurnEvents[i];
    if (!ev) {
      continue;
    }
    if (ev.resetStreakBefore) {
      currentPollingStreak = 0;
    }
    if (ev.isPolling) {
      if (currentPollingStreak === 0) {
        streakStartIdx = i;
      }
      currentPollingStreak += 1;
      if (currentPollingStreak > pollingStreakMax) {
        pollingStreakMax = currentPollingStreak;
      }
      if (currentPollingStreak >= 2) {
        for (let k = streakStartIdx; k <= i; k++) {
          inPollingSequence[k] = true;
        }
      }
    } else {
      currentPollingStreak = 0;
    }
  }

  // Sliding window of 5 tool-bearing turns: >= 3 polling turns (without human reset inside window)
  const WINDOW_SIZE = 5;
  for (let i = 0; i < toolTurnEvents.length; i++) {
    const winStart = Math.max(0, i - WINDOW_SIZE + 1);
    const pollingIndices: number[] = [];
    for (let k = winStart; k <= i; k++) {
      const winEv = toolTurnEvents[k];
      if (!winEv) {
        continue;
      }
      if (k > winStart && winEv.resetStreakBefore) {
        pollingIndices.length = 0;
      }
      if (winEv.isPolling) {
        pollingIndices.push(k);
      }
    }
    if (pollingIndices.length >= 3) {
      for (const idx of pollingIndices) {
        inPollingSequence[idx] = true;
      }
    }
  }

  let pollingSequenceCount = 0;
  let pollingWastedTokens = 0;
  let pollingPeakContextTokens = 0;
  const pollingToolSet = new Set<string>();
  for (let i = 0; i < toolTurnEvents.length; i++) {
    if (!inPollingSequence[i]) {
      continue;
    }
    const ev = toolTurnEvents[i];
    if (!ev) {
      continue;
    }
    pollingSequenceCount += 1;
    pollingWastedTokens += ev.stepTokens;
    if (ev.stepTotalInput > pollingPeakContextTokens) {
      pollingPeakContextTokens = ev.stepTotalInput;
    }
    for (const t of ev.pollingTools) {
      pollingToolSet.add(t);
    }
  }
  const pollingLoopDetected = pollingSequenceCount >= 2;
  const pollingWastePct =
    sessionTotalTokens > 0 && pollingWastedTokens > 0
      ? Math.round((pollingWastedTokens / sessionTotalTokens) * 1000) / 10
      : 0;

  return {
    total_steps: totalSteps,
    user_turns: userTurns,
    assistant_turns: assistantTurns,
    tool_call_count: toolCallCount,
    tool_error_count: toolErrorCount,
    max_consecutive_tool_failures: maxConsecutiveFailures,
    consecutive_failure_tool_type: maxFailureTool,
    has_compact_event: hasCompactEvent,
    steps_since_last_compact: stepsSinceLastCompact,
    loop_detected: maxConsecutiveFailures >= loopThreshold,
    redundant_read_file_count: redundantReadFileCount,
    redundant_read_file_pct:
      readFileCount > 0
        ? Math.round((redundantReadFileCount / readFileCount) * 1000) / 10
        : 0,
    polling_dup_count: pollingDupCount,
    polling_dup_rate_pct:
      toolCallCount > 0
        ? Math.round((pollingDupCount / toolCallCount) * 1000) / 10
        : 0,
    polling_loop_detected: pollingLoopDetected,
    polling_sequence_count: pollingSequenceCount,
    polling_streak_max: pollingStreakMax,
    polling_tools: [...pollingToolSet].sort(),
    polling_wasted_tokens: pollingWastedTokens,
    polling_peak_context_tokens: pollingPeakContextTokens,
    polling_waste_pct: pollingWastePct,
    session_total_tokens: sessionTotalTokens,
    peak_input_tokens: peakInputTokens,
    latest_input_tokens: latestInputTokens,
    large_tool_payload_count: largeToolPayloadCount,
    large_tool_payload_bytes: largeToolPayloadBytes,
    large_tool_payload_amplified_bytes: largeToolPayloadAmplifiedBytes,
    image_block_count: imageBlockCount,
    estimated_image_bytes: estimatedImageBytes,
    image_amplified_bytes: imageAmplifiedBytes,
  };
}

export function emptyTranscriptMeta(): TranscriptStructuralMeta {
  return {
    total_steps: 0,
    user_turns: 0,
    assistant_turns: 0,
    tool_call_count: 0,
    tool_error_count: 0,
    max_consecutive_tool_failures: 0,
    consecutive_failure_tool_type: null,
    has_compact_event: false,
    steps_since_last_compact: 0,
    loop_detected: false,
    redundant_read_file_count: 0,
    redundant_read_file_pct: 0,
    polling_dup_count: 0,
    polling_dup_rate_pct: 0,
    polling_loop_detected: false,
    polling_sequence_count: 0,
    polling_streak_max: 0,
    polling_tools: [],
    polling_wasted_tokens: 0,
    polling_peak_context_tokens: 0,
    polling_waste_pct: 0,
    session_total_tokens: 0,
    peak_input_tokens: 0,
    latest_input_tokens: 0,
    large_tool_payload_count: 0,
    large_tool_payload_bytes: 0,
    large_tool_payload_amplified_bytes: 0,
    image_block_count: 0,
    estimated_image_bytes: 0,
    image_amplified_bytes: 0,
  };
}

export interface TranscriptWindowSummary {
  session_count: number;
  turn_count: number;
  tool_call_count: number;
  earliest_turn_at: string | null;
}

export interface TranscriptActivityFallback {
  source: "transcript_timestamps";
  note: string;
  timezone: string;
  window_5h: TranscriptWindowSummary & {
    estimated_5h_reset_at: string | null;
    estimated_5h_reset_local: string | null;
  };
  window_7d: TranscriptWindowSummary;
  earliest_turn_5h_ms: number | null;
  earliest_turn_7d_ms: number | null;
}

export function extractStructuralTimestampMs(
  parsed: Record<string, unknown>,
): number | null {
  const raw = parsed.created_at ?? parsed.timestamp ?? parsed.ts;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  return null;
}

function formatLocalIsoish(ms: number, timezone?: string): string {
  const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/**
 * Scans ~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript.jsonl
 * strictly for structural timestamps, step/turn counts, and tool-call indicators.
 * PRIVACY RED LINE: NEVER reads, stores, or returns prompt text, model responses,
 * code diffs, file paths, or session UUIDs.
 */
export async function scanTranscriptActivity(options?: {
  brainDir?: string;
  nowMs?: number;
  timezone?: string;
}): Promise<TranscriptActivityFallback> {
  const explicitBrainDir = options?.brainDir;
  let brainDir: string | null;
  if (explicitBrainDir !== undefined) {
    const trimmed = explicitBrainDir.trim();
    brainDir =
      trimmed.length === 0 || isBrainScanDisabledValue(trimmed)
        ? null
        : resolve(trimmed);
  } else {
    brainDir = getAgyBrainDir();
  }

  const nowMs = options?.nowMs ?? Date.now();
  const tz = options?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const cutoff5h = nowMs - 5 * 3600 * 1000;
  const cutoff7d = nowMs - 7 * 86400 * 1000;

  let sessions5h = 0;
  let turns5h = 0;
  let tools5h = 0;
  let earliest5h: number | null = null;

  let sessions7d = 0;
  let turns7d = 0;
  let tools7d = 0;
  let earliest7d: number | null = null;

  let sessionDirs: string[] = [];
  if (brainDir !== null) {
    try {
      const entries = await readdir(brainDir, { withFileTypes: true });
      sessionDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      sessionDirs = [];
    }
  }

  for (const dirName of sessionDirs) {
    const transcriptPath = join(brainDir!, dirName, ".system_generated", "logs", "transcript.jsonl");
    let rawText: string;
    try {
      rawText = await readFile(transcriptPath, "utf8");
    } catch {
      continue;
    }

    let seenIn5h = false;
    let seenIn7d = false;

    for (const line of rawText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const tsMs = extractStructuralTimestampMs(parsed);
      if (tsMs === null || tsMs < cutoff7d || tsMs > nowMs + 60_000) {
        continue;
      }

      const typeStr = typeof parsed.type === "string" ? parsed.type.toUpperCase() : "";
      const sourceStr = typeof parsed.source === "string" ? parsed.source.toUpperCase() : "";
      const roleStr = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";

      const isTurn =
        typeStr === "USER_INPUT" ||
        typeStr === "PLANNER_RESPONSE" ||
        typeStr === "USER_MESSAGE" ||
        typeStr === "ASSISTANT_MESSAGE" ||
        sourceStr === "USER_EXPLICIT" ||
        sourceStr === "MODEL" ||
        roleStr === "user" ||
        roleStr === "assistant" ||
        roleStr === "model" ||
        typeof parsed.step_index === "number";

      const isTool =
        typeStr === "TOOL_CALL" ||
        typeStr === "TOOL_RESULT" ||
        roleStr === "tool" ||
        Boolean(parsed.tool_name);

      if (tsMs >= cutoff7d) {
        seenIn7d = true;
        if (isTurn) turns7d += 1;
        if (isTool) tools7d += 1;
        if (earliest7d === null || tsMs < earliest7d) {
          earliest7d = tsMs;
        }
      }

      if (tsMs >= cutoff5h) {
        seenIn5h = true;
        if (isTurn) turns5h += 1;
        if (isTool) tools5h += 1;
        if (earliest5h === null || tsMs < earliest5h) {
          earliest5h = tsMs;
        }
      }
    }

    if (seenIn5h) sessions5h += 1;
    if (seenIn7d) sessions7d += 1;
  }

  const reset5hMs = earliest5h !== null ? earliest5h + 5 * 3600 * 1000 : null;

  return {
    source: "transcript_timestamps",
    note: "Estimated from local AGY session timestamps; run agycraft-mcp setup for exact token counts.",
    timezone: tz,
    window_5h: {
      session_count: sessions5h,
      turn_count: turns5h,
      tool_call_count: tools5h,
      earliest_turn_at: earliest5h !== null ? new Date(earliest5h).toISOString() : null,
      estimated_5h_reset_at: reset5hMs !== null ? new Date(reset5hMs).toISOString() : null,
      estimated_5h_reset_local: reset5hMs !== null ? formatLocalIsoish(reset5hMs, tz) : null,
    },
    window_7d: {
      session_count: sessions7d,
      turn_count: turns7d,
      tool_call_count: tools7d,
      earliest_turn_at: earliest7d !== null ? new Date(earliest7d).toISOString() : null,
    },
    earliest_turn_5h_ms: earliest5h,
    earliest_turn_7d_ms: earliest7d,
  };
}

/**
 * Builds a Map<conversationId, project_hash> from AGY history.jsonl.
 * PRIVACY RED LINE:
 * - NEVER reads, stores, or returns `display` or any prompt/user text.
 * - Immediately hashes `workspace` with local `.salt` and discards the raw path.
 */
export async function buildConversationProjectIndex(
  historyPath: string | null,
  salt: string,
): Promise<Map<string, string>> {
  const index = new Map<string, string>();
  if (!historyPath) {
    return index;
  }

  let rawText: string;
  try {
    rawText = await readFile(historyPath, "utf8");
  } catch {
    return index;
  }

  for (const line of rawText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const convId =
        typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
      const workspace =
        typeof parsed.workspace === "string" ? parsed.workspace.trim() : "";
      if (convId.length > 0 && workspace.length > 0) {
        index.set(convId, hashProjectPath(workspace, salt));
      }
    } catch {
      // Skip malformed JSONL lines safely
    }
  }

  return index;
}

export interface CollectTranscriptUsageOptions {
  brainDir?: string | null;
  historyPath?: string | null;
  salt?: string;
  saltPath?: string;
  sinceMs?: number;
  nowMs?: number;
  authMode?: AuthMode;
  cliLogEvents?: CliLogAuthEvent[];
  hasMixedAuth?: boolean;
}

export interface TranscriptUsageCollection {
  records: UsageRecord[];
  attributed_session_count: number;
  unattributed_session_count: number;
}

function firstNonNegInt(...candidates: unknown[]): number {
  for (const val of candidates) {
    if (val === null || val === undefined || val === "") {
      continue;
    }
    const n = typeof val === "number" ? val : Number(val);
    if (Number.isFinite(n) && n >= 0) {
      return Math.floor(n);
    }
  }
  return 0;
}

function resolveOptionalPath(
  explicit: string | null | undefined,
  fallbackFn: () => string | null,
): string | null {
  if (explicit === null) {
    return null;
  }
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (trimmed.length === 0 || isBrainScanDisabledValue(trimmed)) {
      return null;
    }
    return resolve(trimmed);
  }
  return fallbackFn();
}

/**
 * Extracts real token & model usage records from AGY brain transcript.jsonl files
 * (e.g. PLANNER_RESPONSE events) and attributes each session to its hashed workspace via history.jsonl.
 * Unattributed derived/subagent sessions receive `project_hash: null` and are counted in `unattributed_session_count`.
 */
export function isPlaceholderOrUnknownModel(raw: unknown): boolean {
  if (typeof raw !== "string") return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const upper = trimmed.toUpperCase();
  return upper === "UNKNOWN" || upper.startsWith("MODEL_PLACEHOLDER_");
}

export function extractTranscriptExplicitModel(
  parsed: Record<string, unknown>,
  usageObj: Record<string, unknown>,
): string | null {
  const raw = parsed.model ?? usageObj.model;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return null;
  return trimmed;
}

interface SubagentLinkMeta {
  parentId: string;
  subagentType: string | null;
  requestedModelTier: RequestedModelTier;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function normalizeRequestedModelTier(raw: unknown): RequestedModelTier {
  if (raw === undefined || raw === null) {
    return "omitted";
  }
  if (typeof raw !== "string") {
    return "unknown";
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return "omitted";
  }
  if (trimmed === "inherit") return "inherit";
  if (trimmed === "flash") return "flash";
  if (trimmed === "flash_lite" || trimmed === "flash-lite") return "flash_lite";
  if (trimmed === "pro") return "pro";
  return "unknown";
}

function extractConversationIdFromEvent(event: Record<string, unknown>): string | null {
  const direct = event.conversationId ?? event.conversation_id;
  if (typeof direct === "string" && UUID_RE.test(direct)) {
    return direct.match(UUID_RE)![0]!;
  }
  for (const key of ["response", "output", "result", "content", "text", "message"] as const) {
    const val = event[key];
    if (typeof val === "string") {
      const m = val.match(UUID_RE);
      if (m?.[0]) {
        return m[0];
      }
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const nested = val as Record<string, unknown>;
      const nestedId = nested.conversationId ?? nested.conversation_id;
      if (typeof nestedId === "string" && UUID_RE.test(nestedId)) {
        return nestedId.match(UUID_RE)![0]!;
      }
      const serialized = JSON.stringify(nested);
      const m = serialized.match(UUID_RE);
      if (m?.[0]) {
        return m[0];
      }
    }
  }
  return null;
}

function asPlainObject(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function extractSubagentInvocationsFromEvents(
  parentSessionId: string,
  events: Record<string, unknown>[],
  childToParent: Map<string, SubagentLinkMeta>,
): void {
  const matchedChildIds = new Set<string>();
  for (let i = 0; i < events.length; i += 1) {
    const parsed = events[i]!;
    const calls: Array<{
      name: string;
      args: Record<string, unknown>;
      callId: string | null;
    }> = [];

    if (Array.isArray(parsed.tool_calls)) {
      for (const tc of parsed.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const tcObj = tc as Record<string, unknown>;
        const rawName = tcObj.tool_name ?? tcObj.name;
        const name = typeof rawName === "string" ? rawName.trim() : "";
        if (name === "invoke_subagent" || name === "swarm") {
          calls.push({
            name,
            args: asPlainObject(
              parseMaybeJsonArgs(
                tcObj.arguments ?? tcObj.args ?? tcObj.input ?? tcObj.params,
              ),
            ),
            callId:
              typeof tcObj.id === "string"
                ? tcObj.id
                : typeof tcObj.call_id === "string"
                  ? tcObj.call_id
                  : null,
          });
        }
      }
    } else {
      const rawName = parsed.tool_name ?? parsed.name;
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (name === "invoke_subagent" || name === "swarm") {
        calls.push({
          name,
          args: asPlainObject(
            parseMaybeJsonArgs(
              parsed.arguments ?? parsed.args ?? parsed.input ?? parsed.params,
            ),
          ),
          callId:
            typeof parsed.id === "string"
              ? parsed.id
              : typeof parsed.call_id === "string"
                ? parsed.call_id
                : null,
        });
      }
    }

    if (calls.length === 0) continue;

    for (const call of calls) {
      const subagentType = sanitizeSubagentType(
        call.args.TypeName ??
          call.args.type_name ??
          call.args.type ??
          call.args.subagent_type ??
          call.args.name,
      );
      const requestedModelTier = normalizeRequestedModelTier(
        call.args.Model ?? call.args.model,
      );

      const maxScan = Math.min(events.length - 1, i + 12);
      let matchedId: string | null = null;

      if (call.callId) {
        for (let j = i + 1; j <= maxScan; j += 1) {
          const ev = events[j]!;
          const evCallId = ev.tool_call_id ?? ev.call_id;
          if (evCallId === call.callId) {
            const candidate = extractConversationIdFromEvent(ev);
            if (candidate && candidate !== parentSessionId) {
              matchedId = candidate;
              break;
            }
          }
        }
      }

      if (!matchedId) {
        for (let j = i + 1; j <= maxScan; j += 1) {
          const ev = events[j]!;
          const candidate = extractConversationIdFromEvent(ev);
          if (
            candidate &&
            candidate !== parentSessionId &&
            !matchedChildIds.has(candidate)
          ) {
            matchedId = candidate;
            break;
          }
        }
      }

      if (matchedId) {
        matchedChildIds.add(matchedId);
        if (!childToParent.has(matchedId)) {
          childToParent.set(matchedId, {
            parentId: parentSessionId,
            subagentType,
            requestedModelTier,
          });
        }
      }
    }
  }
}

function classifySessionRole(events: Record<string, unknown>[]): {
  hasUserExplicit: boolean;
  firstIsSystemSdk: boolean;
} {
  let hasUserExplicit = false;
  let firstIsSystemSdk = false;

  for (let i = 0; i < events.length; i += 1) {
    const parsed = events[i]!;
    const role = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";
    const eventType =
      typeof parsed.type === "string" ? parsed.type.toUpperCase() : "";
    const source =
      typeof parsed.source === "string" ? parsed.source.toUpperCase() : "";

    if (i === 0) {
      firstIsSystemSdk =
        source === "SYSTEM_SDK" ||
        eventType === "SYSTEM_MESSAGE" ||
        eventType === "SYSTEM";
    }
    if (
      source === "USER_EXPLICIT" ||
      role === "user" ||
      eventType === "USER_MESSAGE" ||
      eventType === "USER_INPUT"
    ) {
      hasUserExplicit = true;
    }
  }

  return { hasUserExplicit, firstIsSystemSdk };
}

function resolveProjectHashWithParentChain(
  sessionId: string,
  projectIndex: Map<string, string>,
  childToParent: Map<string, SubagentLinkMeta>,
): string | null {
  const visited = new Set<string>();
  let current: string | undefined = sessionId;
  let depth = 0;
  while (current && depth < 10 && !visited.has(current)) {
    visited.add(current);
    const direct = projectIndex.get(current);
    if (direct) {
      return direct;
    }
    current = childToParent.get(current)?.parentId;
    depth += 1;
  }
  return null;
}

export async function collectTranscriptUsageRecords(
  options?: CollectTranscriptUsageOptions,
): Promise<TranscriptUsageCollection> {
  const brainDir = resolveOptionalPath(options?.brainDir, getAgyBrainDir);
  const historyPath = resolveOptionalPath(options?.historyPath, getAgyHistoryPath);
  const salt = options?.salt ?? (await getOrCreateLocalSalt(options?.saltPath));
  const nowMs = options?.nowMs ?? Date.now();
  const sinceMs = options?.sinceMs;

  const projectIndex = await buildConversationProjectIndex(historyPath, salt);

  const records: UsageRecord[] = [];
  let attributedSessionCount = 0;
  let unattributedSessionCount = 0;

  if (brainDir === null) {
    return {
      records,
      attributed_session_count: 0,
      unattributed_session_count: 0,
    };
  }

  let sessionDirs: string[] = [];
  try {
    const entries = await readdir(brainDir, { withFileTypes: true });
    sessionDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return {
      records,
      attributed_session_count: 0,
      unattributed_session_count: 0,
    };
  }

  // Pass 1: parse all transcripts and build parent -> child subagent graph
  const sessionEventsMap = new Map<
    string,
    {
      parsedEvents: Record<string, unknown>[];
      dominantModel: string | null;
      hasUserExplicit: boolean;
      firstIsSystemSdk: boolean;
    }
  >();
  const childToParent = new Map<string, SubagentLinkMeta>();

  for (const sessionId of sessionDirs) {
    const transcriptPath = join(
      brainDir,
      sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    let rawText: string;
    try {
      rawText = await readFile(transcriptPath, "utf8");
    } catch {
      continue;
    }

    const parsedEvents: Record<string, unknown>[] = [];
    const modelFreq = new Map<string, number>();

    for (const line of rawText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      parsedEvents.push(parsed);

      const uObj =
        parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
          ? (parsed.usage as Record<string, unknown>)
          : {};
      const typeUpper = typeof parsed.type === "string" ? parsed.type.toUpperCase() : "";
      const explicitModel = extractTranscriptExplicitModel(parsed, uObj);
      if (
        typeUpper !== "CHECKPOINT" &&
        explicitModel !== null &&
        !isPlaceholderOrUnknownModel(explicitModel)
      ) {
        modelFreq.set(explicitModel, (modelFreq.get(explicitModel) ?? 0) + 1);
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

    const { hasUserExplicit, firstIsSystemSdk } = classifySessionRole(parsedEvents);
    extractSubagentInvocationsFromEvents(sessionId, parsedEvents, childToParent);

    sessionEventsMap.set(sessionId, {
      parsedEvents,
      dominantModel,
      hasUserExplicit,
      firstIsSystemSdk,
    });
  }

  // Pass 2: emit usage records with inherited project_hash & session_kind attribution
  for (const [sessionId, sessionData] of sessionEventsMap.entries()) {
    const { parsedEvents, dominantModel, hasUserExplicit, firstIsSystemSdk } = sessionData;
    const subagentMeta = childToParent.get(sessionId);
    const isUserSubagent =
      !hasUserExplicit && (firstIsSystemSdk || subagentMeta !== undefined);
    const baseSessionKind: SessionKind = isUserSubagent ? "user_subagent" : "parent";
    const projectHash = resolveProjectHashWithParentChain(
      sessionId,
      projectIndex,
      childToParent,
    );

    let sessionHadRecord = false;
    let lastSeenModel: string | null = null;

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

      const tsMs = extractStructuralTimestampMs(parsed);
      if (tsMs === null || tsMs > nowMs + 60_000) {
        continue;
      }
      if (sinceMs !== undefined && tsMs < sinceMs) {
        continue;
      }

      const rawInput = firstNonNegInt(
        parsed.input_tokens,
        usageObj.input_tokens,
        usageObj.prompt_tokens,
      );
      const rawCacheRead = firstNonNegInt(
        parsed.cache_read_tokens,
        usageObj.cache_read_tokens,
        usageObj.cached_content_token_count,
      );
      const rawOutput = firstNonNegInt(
        parsed.output_tokens,
        usageObj.output_tokens,
        usageObj.completion_tokens,
      );

      const totalInput = rawInput + rawCacheRead;
      if (
        typeStr !== "PLANNER_RESPONSE" &&
        totalInput === 0 &&
        rawOutput === 0
      ) {
        continue;
      }
      if (totalInput === 0 && rawOutput === 0) {
        continue;
      }

      const attributedModel =
        typeStr === "CHECKPOINT" || !explicitModel
          ? (lastSeenModel ?? dominantModel ?? "unknown")
          : explicitModel;

      const resolvedAuthMode =
        (options?.cliLogEvents && options.cliLogEvents.length > 0) ||
        options?.hasMixedAuth
          ? resolveAuthModeFromCliLogs(options?.cliLogEvents ?? [], tsMs, {
              fallbackAuthMode: options?.authMode ?? "unknown",
              hasMixedAuth: options?.hasMixedAuth,
            })
          : (options?.authMode ?? "unknown");

      const eventSessionKind: SessionKind =
        typeStr === "CHECKPOINT" ? "agy_checkpoint" : baseSessionKind;

      const record = sanitizeUsagePayload(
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
          turn_index: typeof parsed.step_index === "number" ? parsed.step_index : 0,
          project_hash: projectHash,
          auth_mode: resolvedAuthMode,
          session_kind: eventSessionKind,
          parent_session_id:
            eventSessionKind === "user_subagent" ? (subagentMeta?.parentId ?? null) : null,
          subagent_type:
            eventSessionKind === "user_subagent"
              ? (subagentMeta?.subagentType ?? "unknown")
              : null,
          requested_model_tier:
            eventSessionKind === "user_subagent"
              ? (subagentMeta?.requestedModelTier ?? "unknown")
              : null,
        },
        salt,
      );

      records.push(record);
      sessionHadRecord = true;
    }

    if (sessionHadRecord) {
      if (projectHash !== null) {
        attributedSessionCount += 1;
      } else {
        unattributedSessionCount += 1;
      }
    }
  }

  return {
    records,
    attributed_session_count: attributedSessionCount,
    unattributed_session_count: unattributedSessionCount,
  };
}
