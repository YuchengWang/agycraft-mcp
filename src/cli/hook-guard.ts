import { createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { evaluateSessionLifecycle } from "../analyzers/session-lifecycle.js";
import { resolveLocale, type SupportedLocale } from "../i18n.js";
import { getConfigDir } from "../paths.js";
import { appendTraceEvent } from "../utils/trace-logger.js";
import {
  extractTranscriptTailLifecycleMetrics,
  findLatestTranscriptPath,
} from "./hook-check.js";

const DEFAULT_TAIL_BYTES = 32 * 1024;
const DEFAULT_STDIN_TIMEOUT_MS = 500;
const STALE_ENTRY_MS = 10 * 60 * 1000;
const MAX_WINDOW_ENTRIES = 20;
const MAX_SESSIONS = 50;
const CONSECUTIVE_POLL_THRESHOLD = 3;
const CONSECUTIVE_ERROR_THRESHOLD = 3;
const SUBAGENT_WARNING_TOKENS = 150_000;
const SUBAGENT_CRITICAL_TOKENS = 200_000;
const MAIN_SESSION_CRITICAL_TOKENS = 400_000;

const POLLING_TOOLS = new Set([
  "manage_task",
  "manage_subagents",
  "list_tasks",
  "task_status",
]);

const SHELL_TOOLS = new Set(["run_command", "bash", "execute_command"]);

export type HookGuardFormat = "auto" | "agy" | "claude-code";
export type ResolvedHookGuardFormat = "agy" | "claude-code";

export type HookGuardDecision =
  | { decision: "allow" }
  | { decision: "force_ask"; reason: string };

export type HookGuardOutput =
  | HookGuardDecision
  | {
      hookSpecificOutput: {
        hookEventName: "PreToolUse";
        permissionDecision: "allow" | "ask";
        permissionDecisionReason?: string;
      };
    };

export interface HookGuardOptions {
  stdinText?: string;
  transcriptPath?: string;
  brainDir?: string | null;
  stateFilePath?: string;
  traceDir?: string;
  tailBytes?: number;
  nowMs?: number;
  lang?: string;
  format?: HookGuardFormat;
}

interface WatchdogEntry {
  tool: string;
  argsHash: string;
  ts: number;
}

interface WatchdogState {
  sessions: Record<string, WatchdogEntry[]>;
}

interface ParsedToolCall {
  sessionKey: string;
  toolName: string;
  args: Record<string, unknown>;
  transcriptPath?: string;
}

function allowDecision(): HookGuardDecision {
  return { decision: "allow" };
}

function forceAskDecision(reason: string): HookGuardDecision {
  return { decision: "force_ask", reason };
}

function hashValue(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

function stableStringify(val: unknown): string {
  if (val === null || val === undefined) {
    return "";
  }
  if (typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function asRecord(val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

export function detectHookGuardFormat(
  rawText: string,
  format: HookGuardFormat = "auto",
): ResolvedHookGuardFormat {
  if (format === "agy" || format === "claude-code") {
    return format;
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return "agy";
  }
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return "agy";
    }
    const parsed = json as Record<string, unknown>;
    if (parsed.hook_event_name === "PreToolUse") {
      return "claude-code";
    }
    const hasToolCallWrapper =
      parsed.toolCall !== undefined || parsed.tool_call !== undefined;
    if (
      !hasToolCallWrapper &&
      typeof parsed.tool_name === "string" &&
      parsed.tool_input !== undefined
    ) {
      return "claude-code";
    }
  } catch {
    return "agy";
  }
  return "agy";
}

export function formatHookGuardDecision(
  decision: HookGuardDecision,
  format: ResolvedHookGuardFormat,
): HookGuardOutput {
  if (format === "agy") {
    return decision;
  }
  if (decision.decision === "force_ask") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: decision.reason,
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
    },
  };
}

export function parsePreToolUsePayload(rawText: string): ParsedToolCall | null {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return null;
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return null;
  }

  const toolCallObj = asRecord(parsed.toolCall ?? parsed.tool_call);
  const rawToolName =
    toolCallObj.name ??
    toolCallObj.tool_name ??
    parsed.tool_name ??
    parsed.toolName ??
    parsed.name;

  if (typeof rawToolName !== "string" || rawToolName.trim().length === 0) {
    return null;
  }

  const toolName = rawToolName.trim();
  const rawArgs =
    toolCallObj.args ??
    toolCallObj.arguments ??
    toolCallObj.input ??
    parsed.tool_input ??
    parsed.toolInput ??
    parsed.args ??
    parsed.input;

  let args: Record<string, unknown> = {};
  if (typeof rawArgs === "string") {
    try {
      args = asRecord(JSON.parse(rawArgs));
    } catch {
      args = {};
    }
  } else {
    args = asRecord(rawArgs);
  }

  const rawSession =
    parsed.session_id ??
    parsed.sessionId ??
    parsed.conversation_id ??
    parsed.conversationId ??
    parsed.session_hash;

  const sessionKey =
    typeof rawSession === "string" && rawSession.trim().length > 0
      ? hashValue(rawSession.trim())
      : "default";

  const rawTranscript = parsed.transcript_path ?? parsed.transcriptPath;
  const transcriptPath =
    typeof rawTranscript === "string" && rawTranscript.trim().length > 0
      ? rawTranscript.trim()
      : undefined;

  return {
    sessionKey,
    toolName,
    args,
    ...(transcriptPath ? { transcriptPath } : {}),
  };
}

export async function readStdinWithTimeout(
  timeoutMs = DEFAULT_STDIN_TIMEOUT_MS,
): Promise<string> {
  if (process.stdin.readableEnded) {
    return "";
  }
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onEnd);
      process.stdin.off("close", onEnd);
      process.stdin.pause();
    };

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };

    const onEnd = () => {
      finish();
    };

    const timer = setTimeout(() => {
      finish();
    }, timeoutMs);
    timer.unref?.();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.on("close", onEnd);
    process.stdin.resume();
  });
}

async function loadWatchdogState(stateFilePath: string): Promise<WatchdogState> {
  try {
    const raw = await readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<WatchdogState>;
    if (parsed && typeof parsed.sessions === "object" && parsed.sessions !== null) {
      const cleaned: Record<string, WatchdogEntry[]> = {};
      for (const [k, v] of Object.entries(parsed.sessions)) {
        if (!Array.isArray(v)) {
          continue;
        }
        cleaned[k] = v.filter(
          (entry): entry is WatchdogEntry =>
            Boolean(entry) &&
            typeof entry.tool === "string" &&
            typeof entry.argsHash === "string" &&
            typeof entry.ts === "number" &&
            Number.isFinite(entry.ts),
        );
      }
      return { sessions: cleaned };
    }
  } catch {
    // Missing or corrupt state file -> start fresh (fail-open)
  }
  return { sessions: {} };
}

async function saveWatchdogState(
  stateFilePath: string,
  state: WatchdogState,
): Promise<void> {
  try {
    const entries = Object.entries(state.sessions);
    if (entries.length > MAX_SESSIONS) {
      entries.sort((a, b) => {
        const lastA = a[1][a[1].length - 1]?.ts ?? 0;
        const lastB = b[1][b[1].length - 1]?.ts ?? 0;
        return lastB - lastA;
      });
      state.sessions = Object.fromEntries(entries.slice(0, MAX_SESSIONS));
    }
    await mkdir(dirname(stateFilePath), { recursive: true });
    await writeFile(stateFilePath, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Fail-open: never throw on cache write errors
  }
}

function checkShellGuard(
  toolName: string,
  args: Record<string, unknown>,
  locale: SupportedLocale,
): string | null {
  if (!SHELL_TOOLS.has(toolName.toLowerCase())) {
    return null;
  }

  const rawCmd = args.CommandLine ?? args.command ?? args.cmd ?? "";
  const cmd = typeof rawCmd === "string" ? rawCmd : "";

  // Detect sleep <N> polling timers (e.g. sleep 10..3600, sleep 5m, sleep 1h)
  const sleepMatch = /\bsleep\s+(\d+(?:\.\d+)?)\s*([smh])?\b/i.exec(cmd);
  if (sleepMatch) {
    const amount = Number(sleepMatch[1]);
    const unit = (sleepMatch[2] ?? "s").toLowerCase();
    const seconds =
      unit === "h" ? amount * 3600 : unit === "m" ? amount * 60 : amount;
    if (Number.isFinite(seconds) && seconds >= 5) {
      return locale === "zh"
        ? "SHELL_SLEEP_GUARD: 检测到 shell sleep 轮询等待，请改用 schedule 定时唤醒工具。"
        : "SHELL_SLEEP_GUARD: Detected shell sleep timer; use the schedule tool instead of blocking sleep.";
    }
  }

  // Detect async/background command missing NotificationTimeoutSeconds
  const waitMsRaw = args.WaitMsBeforeAsync ?? args.wait_ms_before_async;
  const waitMs =
    typeof waitMsRaw === "number" && Number.isFinite(waitMsRaw)
      ? waitMsRaw
      : undefined;
  const notifSecRaw =
    args.NotificationTimeoutSeconds ?? args.notification_timeout_seconds;
  const hasNotifTimeout =
    typeof notifSecRaw === "number" &&
    Number.isFinite(notifSecRaw) &&
    notifSecRaw > 0;

  const isExplicitBackground =
    args.Background === true ||
    args.background === true ||
    args.is_background === true ||
    /(?:^|\s)nohup\s+|&\s*$/.test(cmd);
  const isSmallAsyncWait = waitMs !== undefined && waitMs <= 2000;

  if ((isExplicitBackground || isSmallAsyncWait) && !hasNotifTimeout) {
    return locale === "zh"
      ? "SHELL_ASYNC_GUARD: 后台/异步命令缺少 NotificationTimeoutSeconds，请补充该参数或改用 schedule。"
      : "SHELL_ASYNC_GUARD: Background/async command missing NotificationTimeoutSeconds; set NotificationTimeoutSeconds or use schedule.";
  }

  return null;
}

function checkHighWatermarkReadGuard(
  toolName: string,
  args: Record<string, unknown>,
  currentInputTokens: number,
  isInteractive: boolean,
  locale: SupportedLocale,
): { reasonCode: string; message: string } | null {
  if (!isInteractive || currentInputTokens < SUBAGENT_WARNING_TOKENS) {
    return null;
  }
  const lowerTool = toolName.trim().toLowerCase();
  if (lowerTool !== "read_file" && lowerTool !== "view_file" && lowerTool !== "read") {
    return null;
  }

  const rawPath =
    args.Path ?? args.path ?? args.AbsolutePath ?? args.file_path ?? args.filePath;
  const targetPath = typeof rawPath === "string" ? rawPath.trim() : "";
  const tokensK = Math.round(currentInputTokens / 1000);

  if (targetPath && /\.(png|jpe?g|webp|gif|bmp|pdf)$/i.test(targetPath)) {
    return {
      reasonCode: "IMAGE_IN_MAIN_SESSION_GUARD",
      message:
        locale === "zh"
          ? `IMAGE_IN_MAIN_SESSION_GUARD: 主会话上下文已达 ${tokensK}K（>=150K），直接读取图片/PDF 会击穿 Prompt Cache 并触发 3–7x TTFT 悬崖，请改派子代理读取并仅回传文本摘要。`
          : `IMAGE_IN_MAIN_SESSION_GUARD: Main session context is at ${tokensK}K (>=150K). Reading images/PDFs here invalidates Prompt Cache and triggers a 3–7x TTFT cliff; delegate to a subagent returning text-only findings.`,
    };
  }

  const hasRangeBounds =
    args.StartLine !== undefined ||
    args.EndLine !== undefined ||
    args.start_line !== undefined ||
    args.end_line !== undefined ||
    args.offset !== undefined ||
    args.limit !== undefined;
  if (!hasRangeBounds) {
    return {
      reasonCode: "UNBOUNDED_READ_GUARD",
      message:
        locale === "zh"
          ? `UNBOUNDED_READ_GUARD: 主会话上下文已达 ${tokensK}K（>=150K），无行号范围读取 (${toolName}) 易引发上下文膨胀；请先用 quick_outline 定位，或传入 StartLine/EndLine（<=200 行）分段读取。`
          : `UNBOUNDED_READ_GUARD: Main session context is at ${tokensK}K (>=150K). Unbounded ${toolName} risks context bloat; use quick_outline first or pass StartLine/EndLine (<=200 lines).`,
    };
  }

  return null;
}

function isUserLine(parsed: Record<string, unknown>): boolean {
  const role = typeof parsed.role === "string" ? parsed.role.toLowerCase() : "";
  const eventType =
    typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
  const source =
    typeof parsed.source === "string" ? parsed.source.toUpperCase() : "";
  return (
    role === "user" ||
    eventType === "user_message" ||
    eventType === "user_input" ||
    source === "USER_EXPLICIT"
  );
}

function classifyToolOutcome(
  parsed: Record<string, unknown>,
): "error" | "success" | "neutral" {
  const eventType =
    typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";
  const status =
    typeof parsed.status === "string" ? parsed.status.toLowerCase() : "";
  const hasErrorField =
    parsed.is_error === true ||
    parsed.ok === false ||
    (typeof parsed.error === "string" && parsed.error.trim().length > 0) ||
    (typeof parsed.error_code === "string" && parsed.error_code.trim().length > 0) ||
    (typeof parsed.error_code === "number" && parsed.error_code !== 0) ||
    (typeof parsed.exit_code === "number" && parsed.exit_code > 0) ||
    (typeof parsed.exitCode === "number" && parsed.exitCode > 0) ||
    status === "error" ||
    status === "failed" ||
    eventType === "tool_error";

  if (hasErrorField) {
    return "error";
  }

  const isToolResult =
    eventType === "tool_result" ||
    eventType === "function_response" ||
    parsed.is_error === false ||
    parsed.ok === true ||
    status === "ok" ||
    status === "success" ||
    parsed.exit_code === 0 ||
    parsed.exitCode === 0;

  if (isToolResult) {
    return "success";
  }

  return "neutral";
}

function firstNonNegInt(...vals: unknown[]): number {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      return Math.floor(v);
    }
  }
  return 0;
}

interface TailTranscriptSummary {
  consecutiveErrors: number;
  claudeLatestInputTokens: number;
  claudeIsSidechain: boolean;
}

export async function inspectTranscriptTail(
  transcriptPath: string,
  tailBytes = DEFAULT_TAIL_BYTES,
): Promise<TailTranscriptSummary> {
  const empty: TailTranscriptSummary = {
    consecutiveErrors: 0,
    claudeLatestInputTokens: 0,
    claudeIsSidechain: false,
  };
  let handle;
  try {
    handle = await open(transcriptPath, "r");
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size === 0) {
      return empty;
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

    let consecutiveErrors = 0;
    let claudeLatestInputTokens = 0;
    let claudeIsSidechain = false;

    for (const line of tailText.split("\n")) {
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

      if (parsed.isSidechain === true) {
        claudeIsSidechain = true;
      }

      const eventType =
        typeof parsed.type === "string" ? parsed.type.toLowerCase() : "";

      // Claude Code user line: may contain tool_result blocks or a plain user prompt
      if (eventType === "user") {
        const msgObj = asRecord(parsed.message);
        const content = msgObj.content ?? parsed.content;
        if (Array.isArray(content)) {
          let sawToolResult = false;
          for (const block of content) {
            const b = asRecord(block);
            if (b.type === "tool_result") {
              sawToolResult = true;
              if (b.is_error === true) {
                consecutiveErrors += 1;
              } else {
                consecutiveErrors = 0;
              }
            }
          }
          if (!sawToolResult) {
            consecutiveErrors = 0;
          }
          continue;
        }
        consecutiveErrors = 0;
        continue;
      }

      // Claude Code assistant line: message.usage
      if (eventType === "assistant" && parsed.message && typeof parsed.message === "object") {
        const msgObj = asRecord(parsed.message);
        const msgUsage = asRecord(msgObj.usage);
        const inputTokens = firstNonNegInt(
          msgUsage.input_tokens,
          msgUsage.prompt_tokens,
        );
        const cacheCreationTokens = firstNonNegInt(
          msgUsage.cache_creation_input_tokens,
        );
        const cacheReadTokens = firstNonNegInt(
          msgUsage.cache_read_input_tokens,
          msgUsage.cache_read_tokens,
          msgUsage.cached_content_token_count,
        );
        const totalInput = inputTokens + cacheCreationTokens + cacheReadTokens;
        if (totalInput > 0) {
          claudeLatestInputTokens = totalInput;
        }
      }

      if (isUserLine(parsed)) {
        consecutiveErrors = 0;
        continue;
      }

      const outcome = classifyToolOutcome(parsed);
      if (outcome === "error") {
        consecutiveErrors += 1;
      } else if (outcome === "success") {
        consecutiveErrors = 0;
      }
    }

    return {
      consecutiveErrors,
      claudeLatestInputTokens,
      claudeIsSidechain,
    };
  } catch {
    return empty;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function countTrailingToolErrors(
  transcriptPath: string,
  tailBytes = DEFAULT_TAIL_BYTES,
): Promise<number> {
  const summary = await inspectTranscriptTail(transcriptPath, tailBytes);
  return summary.consecutiveErrors;
}

export async function runHookGuardFormatted(
  options?: HookGuardOptions,
): Promise<{
  decision: HookGuardDecision;
  format: ResolvedHookGuardFormat;
  output: HookGuardOutput;
}> {
  let resolvedFormat: ResolvedHookGuardFormat =
    options?.format === "claude-code" ? "claude-code" : "agy";
  try {
    const nowMs = options?.nowMs ?? Date.now();
    const locale: SupportedLocale = resolveLocale(options?.lang, process.env);
    const rawStdin =
      options?.stdinText !== undefined
        ? options.stdinText
        : await readStdinWithTimeout(DEFAULT_STDIN_TIMEOUT_MS);

    resolvedFormat = detectHookGuardFormat(rawStdin, options?.format ?? "auto");

    const parsedCall = parsePreToolUsePayload(rawStdin);
    if (!parsedCall) {
      const decision = allowDecision();
      return {
        decision,
        format: resolvedFormat,
        output: formatHookGuardDecision(decision, resolvedFormat),
      };
    }

    const stateFile =
      options?.stateFilePath ?? join(getConfigDir(), "inflight_watchdog.json");
    const state = await loadWatchdogState(stateFile);
    const prevEntries = (state.sessions[parsedCall.sessionKey] ?? []).filter(
      (entry) => nowMs - entry.ts <= STALE_ENTRY_MS,
    );

    const argsHash = hashValue(stableStringify(parsedCall.args));
    const currentEntry: WatchdogEntry = {
      tool: parsedCall.toolName,
      argsHash,
      ts: nowMs,
    };

    const updatedEntries = [...prevEntries, currentEntry].slice(
      -MAX_WINDOW_ENTRIES,
    );
    state.sessions[parsedCall.sessionKey] = updatedEntries;
    await saveWatchdogState(stateFile, state);

    let traceTokens = 0;
    let traceCacheHitPct = 0;
    let traceIsInteractive = true;
    let traceAction = "HOLD_CACHE";
    let traceOutputTokens = 0;
    let traceImageBytes = 0;
    let traceModel: string | undefined;

    const finalize = async (
      decision: HookGuardDecision,
      reasonCode = "GUARD_ALLOW",
    ) => {
      const shouldNotify = decision.decision === "force_ask";
      await appendTraceEvent(
        {
          ts: nowMs,
          stage: "hook_guard",
          session_hash: parsedCall.sessionKey,
          tool: parsedCall.toolName,
          is_interactive: traceIsInteractive,
          ...(traceModel ? { model: traceModel } : {}),
          current_input_tokens: traceTokens,
          recent_cache_hit_pct: traceCacheHitPct,
          action: shouldNotify && traceAction === "HOLD_CACHE" ? "URGENT_ROTATE" : traceAction,
          reason_code: reasonCode,
          should_notify: shouldNotify,
          guard_decision: decision.decision,
          est_http_upload_bytes: Math.round(traceTokens * 4.5 + traceImageBytes),
          est_http_download_bytes: Math.round(traceOutputTokens * 4),
        },
        { traceDir: options?.traceDir, nowMs },
      );
      return {
        decision,
        format: resolvedFormat,
        output: formatHookGuardDecision(decision, resolvedFormat),
      };
    };

    // 1. Polling Loop Guard (>=3 consecutive polling tools or identical calls)
    if (updatedEntries.length >= CONSECUTIVE_POLL_THRESHOLD) {
      const recent = updatedEntries.slice(-CONSECUTIVE_POLL_THRESHOLD);
      const allPolling = recent.every((e) => POLLING_TOOLS.has(e.tool));
      const allIdentical = recent.every(
        (e) =>
          e.tool === currentEntry.tool && e.argsHash === currentEntry.argsHash,
      );
      if (allPolling || allIdentical) {
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `POLLING_LOOP_GUARD: 检测到连续 ${CONSECUTIVE_POLL_THRESHOLD} 次轮询/重复调用 (${currentEntry.tool})，建议 HOLD / COMPACT_NOW 或结束回合等待异步通知。`
              : `POLLING_LOOP_GUARD: Detected ${CONSECUTIVE_POLL_THRESHOLD} consecutive polling/identical calls (${currentEntry.tool}); HOLD / COMPACT_NOW or yield turn.`,
          ),
          "POLLING_LOOP_GUARD",
        );
      }
    }

    // 2. Shell Guard (sleep timer / missing NotificationTimeoutSeconds)
    const shellReason = checkShellGuard(
      parsedCall.toolName,
      parsedCall.args,
      locale,
    );
    if (shellReason) {
      return await finalize(
        forceAskDecision(shellReason),
        shellReason.startsWith("SHELL_SLEEP_GUARD")
          ? "SHELL_SLEEP_GUARD"
          : "SHELL_ASYNC_GUARD",
      );
    }

    // 3. O(1) Tail Transcript & Subagent Token Guard
    const envTranscript = process.env.AGYCRAFT_TRANSCRIPT_PATH?.trim();
    const transcriptPath =
      options?.transcriptPath ??
      parsedCall.transcriptPath ??
      (envTranscript && envTranscript.length > 0 ? envTranscript : undefined) ??
      (await findLatestTranscriptPath(options?.brainDir));

    if (!transcriptPath) {
      return await finalize(allowDecision(), "NO_TRANSCRIPT");
    }

    const tailBytes = options?.tailBytes ?? DEFAULT_TAIL_BYTES;
    const [tailSummary, metrics] = await Promise.all([
      inspectTranscriptTail(transcriptPath, tailBytes),
      extractTranscriptTailLifecycleMetrics(transcriptPath, {
        tailBytes,
        nowMs,
      }),
    ]);

    if (metrics) {
      traceTokens = metrics.current_input_tokens;
      traceCacheHitPct = metrics.recent_cache_hit_pct;
      traceIsInteractive = metrics.is_interactive;
      traceOutputTokens = metrics.latest_output_tokens ?? 0;
      traceImageBytes = metrics.estimated_image_bytes ?? 0;
      traceModel = metrics.model;
    } else if (tailSummary.claudeLatestInputTokens > 0) {
      traceTokens = tailSummary.claudeLatestInputTokens;
      traceIsInteractive = !tailSummary.claudeIsSidechain;
    }

    if (tailSummary.consecutiveErrors >= CONSECUTIVE_ERROR_THRESHOLD) {
      return await finalize(
        forceAskDecision(
          locale === "zh"
            ? `CONSECUTIVE_TOOL_ERRORS: 检测到连续 ${tailSummary.consecutiveErrors} 次工具调用失败，请先复盘根因再继续执行。`
            : `CONSECUTIVE_TOOL_ERRORS: Detected ${tailSummary.consecutiveErrors} consecutive tool errors; pause and diagnose root cause before retrying.`,
        ),
        "CONSECUTIVE_TOOL_ERRORS",
      );
    }

    if (tailSummary.claudeLatestInputTokens > 0) {
      if (
        tailSummary.claudeIsSidechain &&
        tailSummary.claudeLatestInputTokens >= SUBAGENT_CRITICAL_TOKENS
      ) {
        traceAction = "URGENT_ROTATE";
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `COMPACT_NOW: 子代理上下文已达 ${Math.round(tailSummary.claudeLatestInputTokens / 1000)}K（>=200K 熔断阈值），请立即收尾并向主代理汇报。`
              : `COMPACT_NOW: Subagent context reached ${Math.round(tailSummary.claudeLatestInputTokens / 1000)}K (>=200K circuit breaker); wrap up and report back immediately.`,
          ),
          "SUBAGENT_CRITICAL_BLOCK",
        );
      }
      if (
        tailSummary.claudeIsSidechain &&
        tailSummary.claudeLatestInputTokens >= SUBAGENT_WARNING_TOKENS
      ) {
        traceAction = "SUGGEST_COMPACT";
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `SUBAGENT_BUDGET_WARN: 子代理上下文已达 ${Math.round(tailSummary.claudeLatestInputTokens / 1000)}K（>=150K 预警阈值），请收敛已获取结论并准备回传父会话。`
              : `SUBAGENT_BUDGET_WARN: Subagent context reached ${Math.round(tailSummary.claudeLatestInputTokens / 1000)}K (>=150K warning threshold); converge findings and prepare to report back.`,
          ),
          "SUBAGENT_BUDGET_WARN",
        );
      }
      if (
        !tailSummary.claudeIsSidechain &&
        tailSummary.claudeLatestInputTokens >= MAIN_SESSION_CRITICAL_TOKENS
      ) {
        traceAction = "URGENT_ROTATE";
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `COMPACT_NOW: 主会话上下文已达 ${Math.round(tailSummary.claudeLatestInputTokens / 1000)}K（>=400K 熔断阈值），请立即执行 /compact 或新开会话。`
              : `COMPACT_NOW: Main session context reached ${Math.round(tailSummary.claudeLatestInputTokens / 1000)}K (>=400K circuit breaker); run /compact or start a new session immediately.`,
          ),
          "MAIN_CRITICAL_BLOCK",
        );
      }
    }

    if (metrics) {
      const { decision } = evaluateSessionLifecycle(metrics, undefined, {
        nowMs,
        locale,
      });
      traceAction = decision.action;
      if (!metrics.is_interactive && (metrics.current_input_tokens >= SUBAGENT_CRITICAL_TOKENS || decision.subagent_anomaly)) {
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `COMPACT_NOW: 子代理上下文已达 ${Math.round(metrics.current_input_tokens / 1000)}K（>=200K 熔断阈值），请立即收尾并向主代理汇报。`
              : `COMPACT_NOW: Subagent context reached ${Math.round(metrics.current_input_tokens / 1000)}K (>=200K circuit breaker); wrap up and report back immediately.`,
          ),
          "SUBAGENT_CRITICAL_BLOCK",
        );
      }
      if (!metrics.is_interactive && metrics.current_input_tokens >= SUBAGENT_WARNING_TOKENS) {
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `SUBAGENT_BUDGET_WARN: 子代理上下文已达 ${Math.round(metrics.current_input_tokens / 1000)}K（>=150K 预警阈值），请收敛已获取结论并准备回传父会话。`
              : `SUBAGENT_BUDGET_WARN: Subagent context reached ${Math.round(metrics.current_input_tokens / 1000)}K (>=150K warning threshold); converge findings and prepare to report back.`,
          ),
          "SUBAGENT_BUDGET_WARN",
        );
      }
      if (
        metrics.is_interactive &&
        metrics.current_input_tokens >= MAIN_SESSION_CRITICAL_TOKENS
      ) {
        return await finalize(
          forceAskDecision(
            locale === "zh"
              ? `COMPACT_NOW: 主会话上下文已达 ${Math.round(metrics.current_input_tokens / 1000)}K（>=400K 熔断阈值），请立即执行 /compact 或新开会话。`
              : `COMPACT_NOW: Main session context reached ${Math.round(metrics.current_input_tokens / 1000)}K (>=400K circuit breaker); run /compact or start a new session immediately.`,
          ),
          "MAIN_CRITICAL_BLOCK",
        );
      }
      const readGuard = checkHighWatermarkReadGuard(
        parsedCall.toolName,
        parsedCall.args,
        metrics.current_input_tokens,
        metrics.is_interactive,
        locale,
      );
      if (readGuard) {
        return await finalize(
          forceAskDecision(readGuard.message),
          readGuard.reasonCode,
        );
      }
      return await finalize(allowDecision(), decision.reason_code);
    }

    return await finalize(allowDecision(), "GUARD_ALLOW");
  } catch {
    const decision = allowDecision();
    return {
      decision,
      format: resolvedFormat,
      output: formatHookGuardDecision(decision, resolvedFormat),
    };
  }
}

export async function runHookGuard(
  options?: HookGuardOptions,
): Promise<HookGuardDecision> {
  const { decision } = await runHookGuardFormatted(options);
  return decision;
}
