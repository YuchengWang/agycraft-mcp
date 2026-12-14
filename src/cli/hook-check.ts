import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  evaluateSessionLifecycle,
  formatCompactAdoptedCelebration,
  formatLifecycleTelemetryTag,
  type AlertCooldownState,
  type LifecycleAction,
  type SessionLifecycleDecision,
  type SessionLifecycleMetrics,
} from "../analyzers/session-lifecycle.js";
import { resolveLocale, type SupportedLocale } from "../i18n.js";
import { getAgyBrainDir, getCacheDir } from "../paths.js";
import { appendTraceEvent } from "../utils/trace-logger.js";

const DEFAULT_TAIL_BYTES = 32 * 1024;
const HEAD_PROBE_BYTES = 4 * 1024;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const MAX_STATE_SESSIONS = 50;

export interface HookCheckOptions {
  transcriptPath?: string;
  brainDir?: string | null;
  stateFilePath?: string;
  traceDir?: string;
  handoffDir?: string;
  cwd?: string;
  tailBytes?: number;
  nowMs?: number;
  lang?: string;
}

export interface HookCheckResult {
  transcript_found: boolean;
  decision: SessionLifecycleDecision;
  metrics?: SessionLifecycleMetrics;
  state_file: string;
  celebration_message?: string;
  telemetry_tag?: string;
  handoff_found?: boolean;
}

export interface PendingAdvice {
  action: LifecycleAction;
  notified_at_turn: number;
  notified_at_tokens: number;
  notified_at_ms: number;
  turns_elapsed?: number;
}

export interface PersistedSessionState extends AlertCooldownState {
  pending_advice?: PendingAdvice;
}

interface PersistedAdviceState {
  sessions: Record<string, PersistedSessionState>;
}

function firstNonNegInt(...vals: unknown[]): number {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      return Math.floor(v);
    }
  }
  return 0;
}

function extractTsMs(parsed: Record<string, unknown>): number | null {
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

function inferModelContextLimit(model: string | null): number {
  if (!model) {
    return 512_000;
  }
  const lower = model.toLowerCase();
  if (lower.includes("gemini-2.5") || lower.includes("gemini-1.5") || lower.includes("1m")) {
    return 1_000_000;
  }
  return 512_000;
}

function estimateImageBytesInRecord(parsed: Record<string, unknown>): number {
  let bytes = 0;
  const scanBlocks = (raw: unknown) => {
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
        } else if (imgUrl && typeof imgUrl.url === "string" && imgUrl.url.startsWith("data:image/")) {
          bytes += imgUrl.url.length;
        } else {
          bytes += 100_000;
        }
      } else {
        const inline =
          (b.inlineData && typeof b.inlineData === "object"
            ? (b.inlineData as Record<string, unknown>)
            : null) ??
          (b.inline_data && typeof b.inline_data === "object"
            ? (b.inline_data as Record<string, unknown>)
            : null);
        if (inline && typeof inline.data === "string") {
          bytes += inline.data.length;
        }
      }
    }
  };

  scanBlocks(parsed.content);
  scanBlocks(parsed.parts);
  if (parsed.message && typeof parsed.message === "object") {
    const msg = parsed.message as Record<string, unknown>;
    scanBlocks(msg.content);
    scanBlocks(msg.parts);
  }
  return bytes;
}

function isUserLine(parsed: Record<string, unknown>): boolean {
  const role = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";
  const eventType = typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
  const source = typeof parsed.source === "string" ? parsed.source.toUpperCase() : "";
  return (
    role === "user" ||
    eventType === "user_message" ||
    eventType === "user_input" ||
    source === "USER_EXPLICIT"
  );
}

export async function findLatestTranscriptPath(
  brainDir?: string | null,
): Promise<string | null> {
  const dirsToScan: string[] = [];
  if (brainDir !== undefined) {
    if (!brainDir) {
      return null;
    }
    dirsToScan.push(brainDir);
  } else {
    const primaryDir = getAgyBrainDir();
    if (!primaryDir) {
      return null;
    }
    dirsToScan.push(primaryDir);
    if (!process.env.AGYCRAFT_BRAIN_DIR?.trim()) {
      const desktopBrainDir = join(homedir(), ".gemini", "antigravity", "brain");
      if (desktopBrainDir !== primaryDir) {
        dirsToScan.push(desktopBrainDir);
      }
    }
  }

  let latestPath: string | null = null;
  let latestMtimeMs = -1;

  for (const dir of dirsToScan) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const candidate = join(
        dir,
        entry.name,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      try {
        const s = await stat(candidate);
        if (s.isFile() && s.mtimeMs > latestMtimeMs) {
          latestMtimeMs = s.mtimeMs;
          latestPath = candidate;
        }
      } catch {
        // Ignore missing transcript
      }
    }
  }

  return latestPath;
}

export async function extractTranscriptTailLifecycleMetrics(
  transcriptPath: string,
  options?: { tailBytes?: number; nowMs?: number },
): Promise<SessionLifecycleMetrics | null> {
  const tailBytes = options?.tailBytes ?? DEFAULT_TAIL_BYTES;
  const nowMs = options?.nowMs ?? Date.now();

  let handle;
  try {
    handle = await open(transcriptPath, "r");
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size === 0) {
      return null;
    }

    const readStart = Math.max(0, fileStat.size - tailBytes);
    const readLen = Math.min(fileStat.size, tailBytes);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, readStart);
    let tailText = buf.subarray(0, bytesRead).toString("utf8");

    if (readStart > 0) {
      const firstNewline = tailText.indexOf("\n");
      if (firstNewline !== -1) {
        tailText = tailText.slice(firstNewline + 1);
      } else {
        tailText = "";
      }
    }

    const lines = tailText.split("\n");
    let userTurns = 0;
    let plannerTurnsSinceCompact = 0;
    let maxStepIndex = 0;
    let hasRecentCompact = false;
    let lastEventTsMs: number | null = null;
    let latestModel: string | null = null;
    let latestOutputTokens = 0;
    let estimatedImageBytes = 0;
    let recent429Count = 0;
    let recentOverflowCount = 0;

    const tokenEvents: Array<{ totalInput: number; cacheRead: number }> = [];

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

      const tsMs = extractTsMs(parsed);
      if (tsMs !== null && (lastEventTsMs === null || tsMs > lastEventTsMs)) {
        lastEventTsMs = tsMs;
      }

      if (typeof parsed.step_index === "number" && parsed.step_index > maxStepIndex) {
        maxStepIndex = Math.floor(parsed.step_index);
      }

      const eventType =
        typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
      const role = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";

      if (eventType === "compact" || eventType === "compaction") {
        hasRecentCompact = true;
        plannerTurnsSinceCompact = 0;
        continue;
      }

      if (isUserLine(parsed)) {
        userTurns += 1;
      } else if (
        role === "assistant" ||
        role === "model" ||
        eventType === "assistant_message" ||
        eventType === "planner_response"
      ) {
        plannerTurnsSinceCompact += 1;
      }

      const usageObj =
        parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
          ? (parsed.usage as Record<string, unknown>)
          : {};
      const modelVal = parsed.model ?? usageObj.model;
      if (typeof modelVal === "string" && modelVal.trim().length > 0) {
        latestModel = modelVal.trim();
      }

      const inputTokens = firstNonNegInt(
        parsed.input_tokens,
        usageObj.input_tokens,
        usageObj.prompt_tokens,
      );
      const cacheReadTokens = firstNonNegInt(
        parsed.cache_read_tokens,
        usageObj.cache_read_tokens,
        usageObj.cached_content_token_count,
      );
      const outputTokens = firstNonNegInt(
        parsed.output_tokens,
        usageObj.output_tokens,
        usageObj.completion_tokens,
      );
      if (outputTokens > 0) {
        latestOutputTokens = outputTokens;
      }
      estimatedImageBytes += estimateImageBytesInRecord(parsed);
      const totalInput = inputTokens + cacheReadTokens;
      if (totalInput > 0) {
        tokenEvents.push({ totalInput, cacheRead: cacheReadTokens });
      }

      const errRaw = String(
        parsed.error_code ?? parsed.error ?? parsed.status_code ?? "",
      ).toUpperCase();
      const within5m = tsMs === null || nowMs - tsMs <= FIVE_MINUTES_MS;
      if (within5m && errRaw.length > 0) {
        if (errRaw.includes("429") || errRaw.includes("RESOURCE_EXHAUSTED")) {
          recent429Count += 1;
        }
        if (
          errRaw.includes("CONTEXT_OVERFLOW") ||
          errRaw.includes("OVERFLOW") ||
          errRaw.includes("CONTEXT_LENGTH_EXCEEDED") ||
          errRaw.includes("TOO_MANY_TOKENS")
        ) {
          recentOverflowCount += 1;
        }
      }
    }

    // If file is larger than tailBytes and no user turn appeared in tail,
    // probe the first 4KB (O(1)) to distinguish interactive sessions from subagents.
    let hasUserInHead = false;
    if (readStart > 0 && userTurns === 0) {
      const headLen = Math.min(fileStat.size, HEAD_PROBE_BYTES);
      const headBuf = Buffer.allocUnsafe(headLen);
      const headRes = await handle.read(headBuf, 0, headLen, 0);
      const headText = headBuf.subarray(0, headRes.bytesRead).toString("utf8");
      for (const line of headText.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (isUserLine(parsed)) {
            hasUserInHead = true;
            break;
          }
        } catch {
          // Ignore truncated last line of head probe
        }
      }
    }

    const latestTokens =
      tokenEvents.length > 0 ? tokenEvents[tokenEvents.length - 1]!.totalInput : 0;
    const prevTokens =
      tokenEvents.length >= 2 ? tokenEvents[tokenEvents.length - 2]!.totalInput : undefined;

    const last3 = tokenEvents.slice(-3);
    const sumInput3 = last3.reduce((s, e) => s + e.totalInput, 0);
    const sumCache3 = last3.reduce((s, e) => s + e.cacheRead, 0);
    const recentCacheHitPct =
      sumInput3 > 0 ? Math.round((sumCache3 / sumInput3) * 1000) / 10 : 0;

    const idleGapSec =
      lastEventTsMs !== null ? Math.max(0, (nowMs - lastEventTsMs) / 1000) : 0;

    const effectiveTurns = hasRecentCompact
      ? plannerTurnsSinceCompact
      : Math.max(plannerTurnsSinceCompact, maxStepIndex);

    return {
      session_hash: createHash("sha256")
        .update(transcriptPath)
        .digest("hex")
        .slice(0, 12),
      is_interactive: userTurns > 0 || hasUserInHead,
      planner_turns_since_compact: effectiveTurns,
      current_input_tokens: latestTokens,
      recent_cache_hit_pct: recentCacheHitPct,
      idle_gap_sec: idleGapSec,
      recent_429_count: recent429Count,
      recent_overflow_count: recentOverflowCount,
      model_context_limit: inferModelContextLimit(latestModel),
      ...(hasRecentCompact ? { has_recent_compact: true } : {}),
      ...(prevTokens !== undefined ? { previous_input_tokens: prevTokens } : {}),
      ...(latestModel ? { model: latestModel } : {}),
      ...(latestOutputTokens > 0 ? { latest_output_tokens: latestOutputTokens } : {}),
      ...(estimatedImageBytes > 0 ? { estimated_image_bytes: estimatedImageBytes } : {}),
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function loadAdviceState(stateFilePath: string): Promise<PersistedAdviceState> {
  try {
    const raw = await readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedAdviceState>;
    if (parsed && typeof parsed.sessions === "object" && parsed.sessions !== null) {
      return { sessions: { ...parsed.sessions } };
    }
  } catch {
    // Missing or corrupt state file -> start fresh
  }
  return { sessions: {} };
}

async function saveAdviceState(
  stateFilePath: string,
  state: PersistedAdviceState,
): Promise<void> {
  try {
    const entries = Object.entries(state.sessions);
    if (entries.length > MAX_STATE_SESSIONS) {
      entries.sort((a, b) => b[1].last_notified_ms - a[1].last_notified_ms);
      state.sessions = Object.fromEntries(entries.slice(0, MAX_STATE_SESSIONS));
    }
    await mkdir(dirname(stateFilePath), { recursive: true });
    await writeFile(stateFilePath, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Never fail hook execution due to cache write issues
  }
}

async function hasRecentHandoffFile(
  handoffDir: string,
  nowMs: number,
  maxAgeMs = 10 * 60 * 1000,
): Promise<boolean> {
  try {
    const entries = await readdir(handoffDir);
    const candidates = entries.filter((name) => /^handoff.*\.md$/i.test(name));
    for (const name of candidates) {
      try {
        const s = await stat(join(handoffDir, name));
        if (s.isFile() && nowMs - s.mtimeMs <= maxAgeMs) {
          return true;
        }
      } catch {
        // ignore unreadable candidate
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function runHookCheck(
  options?: HookCheckOptions,
): Promise<HookCheckResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const locale: SupportedLocale = resolveLocale(options?.lang, process.env);
  const stateFile =
    options?.stateFilePath ?? join(getCacheDir(), "session_advice_state.json");

  const transcriptPath =
    options?.transcriptPath ?? (await findLatestTranscriptPath(options?.brainDir));

  if (!transcriptPath) {
    return {
      transcript_found: false,
      decision: {
        action: "HOLD_CACHE",
        reason_code: "BELOW_THRESHOLD",
        should_notify: false,
      },
      state_file: stateFile,
    };
  }

  const metrics = await extractTranscriptTailLifecycleMetrics(transcriptPath, {
    tailBytes: options?.tailBytes,
    nowMs,
  });

  if (!metrics) {
    return {
      transcript_found: false,
      decision: {
        action: "HOLD_CACHE",
        reason_code: "BELOW_THRESHOLD",
        should_notify: false,
      },
      state_file: stateFile,
    };
  }

  const state = await loadAdviceState(stateFile);
  const prevState = state.sessions[metrics.session_hash];
  const { decision, nextState } = evaluateSessionLifecycle(metrics, prevState, {
    nowMs,
    locale,
  });

  const nextPersisted: PersistedSessionState = { ...nextState };
  let celebrationMessage: string | undefined;
  if (decision.reset_applied && prevState?.pending_advice) {
    const pending = prevState.pending_advice;
    const turnsToAdopt =
      typeof pending.turns_elapsed === "number"
        ? pending.turns_elapsed + 1
        : Math.max(0, metrics.planner_turns_since_compact - pending.notified_at_turn);
    const tokensDropped = Math.max(
      0,
      pending.notified_at_tokens - metrics.current_input_tokens,
    );
    if (tokensDropped >= 20_000) {
      celebrationMessage = formatCompactAdoptedCelebration(
        pending.notified_at_tokens,
        metrics.current_input_tokens,
        tokensDropped,
        locale,
      );
    }
    await appendTraceEvent(
      {
        ts: nowMs,
        stage: "lifecycle_outcome",
        session_hash: metrics.session_hash,
        is_interactive: metrics.is_interactive,
        outcome: "compact_adopted",
        advised_action: pending.action,
        turns_to_adopt: turnsToAdopt,
        tokens_before: pending.notified_at_tokens,
        tokens_after: metrics.current_input_tokens,
        tokens_dropped: tokensDropped,
      },
      { traceDir: options?.traceDir, nowMs },
    );
  } else if (prevState?.pending_advice) {
    nextPersisted.pending_advice = {
      ...prevState.pending_advice,
      turns_elapsed: (prevState.pending_advice.turns_elapsed ?? 0) + 1,
    };
  } else if (decision.should_notify && decision.action !== "HOLD_CACHE") {
    nextPersisted.pending_advice = {
      action: decision.action,
      notified_at_turn: metrics.planner_turns_since_compact,
      notified_at_tokens: metrics.current_input_tokens,
      notified_at_ms: nowMs,
      turns_elapsed: 0,
    };
  }

  state.sessions[metrics.session_hash] = nextPersisted;
  await saveAdviceState(stateFile, state);

  const estHttpUploadBytes = Math.round(
    metrics.current_input_tokens * 4.5 + (metrics.estimated_image_bytes ?? 0),
  );
  const estHttpDownloadBytes = Math.round((metrics.latest_output_tokens ?? 0) * 4);
  await appendTraceEvent(
    {
      ts: nowMs,
      stage: "hook_check",
      session_hash: metrics.session_hash,
      is_interactive: metrics.is_interactive,
      ...(metrics.model ? { model: metrics.model } : {}),
      current_input_tokens: metrics.current_input_tokens,
      recent_cache_hit_pct: metrics.recent_cache_hit_pct,
      planner_turns_since_compact: metrics.planner_turns_since_compact,
      action: decision.action,
      reason_code: decision.reason_code,
      should_notify: decision.should_notify,
      est_http_upload_bytes: estHttpUploadBytes,
      est_http_download_bytes: estHttpDownloadBytes,
    },
    { traceDir: options?.traceDir, nowMs },
  );

  const telemetryTag = formatLifecycleTelemetryTag(metrics);
  let handoffFound: boolean | undefined;
  if (
    decision.should_notify &&
    decision.message &&
    (decision.action === "SUGGEST_NEW_SESSION" || decision.action === "URGENT_ROTATE")
  ) {
    const handoffDir =
      options?.handoffDir ?? join(options?.cwd ?? process.cwd(), "tmp");
    handoffFound = await hasRecentHandoffFile(handoffDir, nowMs);
    if (!handoffFound) {
      decision.message +=
        locale === "zh"
          ? "（未检测到近期 tmp/handoff*.md，建议先将当前状态落盘再切换会话）"
          : " (No recent tmp/handoff*.md found; write a handoff file before rotating.)";
    }
  }

  return {
    transcript_found: true,
    decision,
    metrics,
    state_file: stateFile,
    telemetry_tag: telemetryTag,
    ...(handoffFound !== undefined ? { handoff_found: handoffFound } : {}),
    ...(celebrationMessage ? { celebration_message: celebrationMessage } : {}),
  };
}

export type HookCheckFormat = "auto" | "agy" | "claude-code";
export type ResolvedHookCheckFormat = "agy" | "claude-code";

export type HookCheckHostOutput =
  | Record<string, never>
  | {
      decision?: "continue";
      injectSteps: Array<{
        systemMessage: {
          systemMessage: string;
        };
      }>;
    }
  | {
      decision: "block";
      reason: string;
      systemMessage: string;
    }
  | {
      systemMessage: string;
    };

export interface StopHookContext {
  format: ResolvedHookCheckFormat;
  stopHookActive: boolean;
  transcriptPath?: string;
}

export function parseStopHookContext(
  rawText: string,
  format: HookCheckFormat = "auto",
): StopHookContext {
  const forcedFormat: ResolvedHookCheckFormat | null =
    format === "agy" || format === "claude-code" ? format : null;
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { format: forcedFormat ?? "agy", stopHookActive: false };
  }
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return { format: forcedFormat ?? "agy", stopHookActive: false };
    }
    const parsed = json as Record<string, unknown>;
    const isClaudeCode =
      parsed.hook_event_name === "Stop" ||
      parsed.stop_hook_active !== undefined;
    const stopHookActive =
      parsed.stop_hook_active === true ||
      (typeof parsed.executionNum === "number" && parsed.executionNum >= 1) ||
      (typeof parsed.execution_num === "number" && parsed.execution_num >= 1);
    const transcriptPath =
      typeof parsed.transcript_path === "string" && parsed.transcript_path.trim().length > 0
        ? parsed.transcript_path.trim()
        : undefined;
    return {
      format: forcedFormat ?? (isClaudeCode ? "claude-code" : "agy"),
      stopHookActive,
      ...(transcriptPath ? { transcriptPath } : {}),
    };
  } catch {
    return { format: forcedFormat ?? "agy", stopHookActive: false };
  }
}

const LOCALE_FOLLOW_DIRECTIVE =
  " (Surface this notice to the user in the exact language of their current conversation.)";

export function formatHookCheckOutput(
  result: HookCheckResult,
  format: ResolvedHookCheckFormat = "agy",
  stopHookActive = false,
): HookCheckHostOutput {
  if (stopHookActive) {
    return {};
  }
  if (result.decision.should_notify && result.decision.message) {
    const tagPrefix = result.telemetry_tag ? `${result.telemetry_tag} ` : "";
    const localizedMsg = `${tagPrefix}${result.decision.message}${LOCALE_FOLLOW_DIRECTIVE}`;
    if (format === "claude-code") {
      return {
        decision: "block",
        reason: localizedMsg,
        systemMessage: result.decision.message,
      };
    }
    return {
      decision: "continue",
      injectSteps: [
        {
          systemMessage: {
            systemMessage: localizedMsg,
          },
        },
      ],
    };
  }
  if (result.celebration_message) {
    const localizedCelebration = `${result.celebration_message}${LOCALE_FOLLOW_DIRECTIVE}`;
    if (format === "claude-code") {
      return { systemMessage: result.celebration_message };
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: localizedCelebration,
          },
        },
      ],
    };
  }
  return {};
}
