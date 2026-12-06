import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  getOrCreateLocalSalt,
  hashProjectPath,
  hashSessionId,
  sanitizeModelName,
  sanitizeUsagePayload,
  type UsageRecord,
} from "../privacy.js";

export function getDefaultCodexSessionsDir(): string {
  return join(homedir(), ".codex", "sessions");
}

/**
 * Recursively discovers `.jsonl` session files under `~/.codex/sessions/` (or a custom `codexDir`).
 * Skips non-jsonl files and returns an empty array if the directory does not exist.
 */
export async function listCodexFiles(
  codexDir?: string | null,
): Promise<string[]> {
  if (codexDir === null) {
    return [];
  }
  const rootDir = codexDir ?? getDefaultCodexSessionsDir();
  const files: string[] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(fullPath);
      }
    }
  };

  await walk(rootDir);
  files.sort();
  return files;
}

function toNonNegInt(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return 0;
  }
  return Math.floor(val);
}

function mapCodexProvider(rawProvider: unknown): UsageRecord["provider"] {
  if (typeof rawProvider !== "string") {
    return "openai";
  }
  const normalized = rawProvider.trim().toLowerCase();
  if (normalized === "openai") return "openai";
  if (normalized === "anthropic") return "anthropic";
  if (normalized === "google") return "google";
  if (normalized === "antigravity") return "antigravity";
  return normalized.length > 0 ? "other" : "openai";
}

function extractExitCodeFromPayload(payload: Record<string, unknown>): number | null {
  if (typeof payload.exit_code === "number" && Number.isFinite(payload.exit_code)) {
    return Math.trunc(payload.exit_code);
  }
  const meta =
    payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
      ? (payload.metadata as Record<string, unknown>)
      : null;
  if (meta && typeof meta.exit_code === "number" && Number.isFinite(meta.exit_code)) {
    return Math.trunc(meta.exit_code);
  }
  if (typeof payload.output === "string" && payload.output.trim().startsWith("{")) {
    try {
      const parsedOutput = JSON.parse(payload.output) as Record<string, unknown>;
      if (typeof parsedOutput.exit_code === "number" && Number.isFinite(parsedOutput.exit_code)) {
        return Math.trunc(parsedOutput.exit_code);
      }
      const outMeta =
        parsedOutput.metadata &&
        typeof parsedOutput.metadata === "object" &&
        !Array.isArray(parsedOutput.metadata)
          ? (parsedOutput.metadata as Record<string, unknown>)
          : null;
      if (outMeta && typeof outMeta.exit_code === "number" && Number.isFinite(outMeta.exit_code)) {
        return Math.trunc(outMeta.exit_code);
      }
    } catch {
      // Ignore non-JSON output strings
    }
  }
  return null;
}

/**
 * Parses Codex CLI JSONL lines into whitelisted `UsageRecord` items.
 * Extracts token usage ONLY from `type === "event_msg"` where `payload.type === "token_count"`
 * using `payload.info.last_token_usage` (ignoring `token_usage_record` to prevent double counting).
 */
export function parseCodexLines(
  lines: string[],
  options: {
    salt: string;
    sinceMs?: number;
    fallbackSessionId?: string;
    initialModel?: string;
  },
): { records: UsageRecord[]; lastModel?: string } {
  let sessionId = options.fallbackSessionId ?? "codex-session";
  let cwd: string | null = null;
  let provider: UsageRecord["provider"] = "openai";
  let contextWindow = 0;
  let sessionKind: "parent" | "user_subagent" = "parent";
  let parentThreadId: string | null = null;
  let currentModel = options.initialModel ?? "unknown";

  let pendingToolCalls = 0;
  let pendingErrorCode: string | null = null;
  let turnIndex = 0;
  const records: UsageRecord[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = typeof entry.type === "string" ? entry.type : "";
    const payload =
      entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
        ? (entry.payload as Record<string, unknown>)
        : null;

    if (entryType === "session_meta" && payload) {
      const metaSessionId = payload.session_id ?? payload.id;
      if (typeof metaSessionId === "string" && metaSessionId.trim().length > 0) {
        sessionId = metaSessionId.trim();
      }
      if (typeof payload.cwd === "string" && payload.cwd.trim().length > 0) {
        cwd = payload.cwd.trim();
      }
      if (payload.model_provider !== undefined) {
        provider = mapCodexProvider(payload.model_provider);
      }
      if (typeof payload.context_window === "number" && Number.isFinite(payload.context_window) && payload.context_window > 0) {
        contextWindow = Math.floor(payload.context_window);
      }
      const sourceObj =
        payload.source && typeof payload.source === "object" && !Array.isArray(payload.source)
          ? (payload.source as Record<string, unknown>)
          : null;
      const hasSubagent =
        (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim().length > 0) ||
        Boolean(sourceObj?.subagent);
      if (hasSubagent) {
        sessionKind = "user_subagent";
      }
      if (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim().length > 0) {
        parentThreadId = payload.parent_thread_id.trim();
      }
      continue;
    }

    if (entryType === "turn_context" && payload) {
      if (typeof payload.model === "string" && payload.model.trim().length > 0) {
        currentModel = sanitizeModelName(payload.model);
      }
      if (typeof payload.cwd === "string" && payload.cwd.trim().length > 0) {
        cwd = payload.cwd.trim();
      }
      continue;
    }

    if (entryType === "response_item" && payload) {
      const pType = typeof payload.type === "string" ? payload.type : "";
      if (pType === "function_call" || pType === "custom_tool_call") {
        pendingToolCalls += 1;
      } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
        const exitCode = extractExitCodeFromPayload(payload);
        if (exitCode !== null && exitCode !== 0) {
          pendingErrorCode = `EXIT_${exitCode}`;
        } else if (payload.is_error === true || payload.status === "error") {
          pendingErrorCode = pendingErrorCode ?? "TOOL_ERROR";
        }
      }
      continue;
    }

    if (entryType === "event_msg" && payload && payload.type === "token_count") {
      const info =
        payload.info && typeof payload.info === "object" && !Array.isArray(payload.info)
          ? (payload.info as Record<string, unknown>)
          : null;
      const lastUsage =
        info?.last_token_usage &&
        typeof info.last_token_usage === "object" &&
        !Array.isArray(info.last_token_usage)
          ? (info.last_token_usage as Record<string, unknown>)
          : null;

      if (!lastUsage) {
        continue;
      }

      const rawInput = toNonNegInt(lastUsage.input_tokens);
      const cachedInput = toNonNegInt(lastUsage.cached_input_tokens);
      const outputTokens = toNonNegInt(lastUsage.output_tokens);
      const reasoningTokens = toNonNegInt(lastUsage.reasoning_output_tokens);
      const totalTokens = toNonNegInt(lastUsage.total_tokens);

      // Ensure uncached + cache_read is consistent and never negative:
      // If total_tokens === rawInput + cachedInput + outputTokens (and cachedInput > 0),
      // then rawInput is already uncached; otherwise rawInput includes cachedInput.
      const uncachedInput =
        cachedInput === 0
          ? rawInput
          : totalTokens > 0 && rawInput + cachedInput + outputTokens === totalTokens
            ? rawInput
            : Math.max(0, rawInput - cachedInput);

      if (
        uncachedInput === 0 &&
        cachedInput === 0 &&
        outputTokens === 0 &&
        reasoningTokens === 0 &&
        pendingErrorCode === null
      ) {
        continue;
      }

      const model = sanitizeModelName(
        payload.model ?? info?.model ?? currentModel,
      );
      if (model !== "unknown") {
        currentModel = model;
      }

      const totalInputForPct = totalTokens > 0 ? totalTokens : uncachedInput + cachedInput + outputTokens;
      const contextUsedPct =
        contextWindow > 0 && totalInputForPct > 0
          ? Math.min(100, Math.round((totalInputForPct / contextWindow) * 1000) / 10)
          : null;

      turnIndex += 1;
      const record = sanitizeUsagePayload(
        {
          ts: entry.timestamp ?? entry.ts ?? payload.timestamp,
          provider,
          product: "codex",
          session_hash: hashSessionId(sessionId, options.salt),
          project_hash: cwd ? hashProjectPath(cwd, options.salt) : null,
          model,
          input_tokens: uncachedInput,
          cache_read_tokens: cachedInput,
          output_tokens: outputTokens,
          thinking_tokens: reasoningTokens,
          context_used_pct: contextUsedPct,
          tool_calls: pendingToolCalls,
          turn_index: turnIndex,
          error_code: pendingErrorCode,
          session_kind: sessionKind,
          parent_session_id: parentThreadId,
        },
        options.salt,
      );

      pendingToolCalls = 0;
      pendingErrorCode = null;

      if (options.sinceMs === undefined || Date.parse(record.ts) >= options.sinceMs) {
        records.push(record);
      }
    }
  }

  // If a tool error occurred after the final token_count (or with no token_count), preserve it
  if (pendingErrorCode !== null) {
    const lastRec = records[records.length - 1];
    if (lastRec && !lastRec.error_code) {
      lastRec.error_code = pendingErrorCode;
    } else {
      turnIndex += 1;
      const errRec = sanitizeUsagePayload(
        {
          provider,
          product: "codex",
          session_hash: hashSessionId(sessionId, options.salt),
          project_hash: cwd ? hashProjectPath(cwd, options.salt) : null,
          model: currentModel,
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          context_used_pct: null,
          tool_calls: pendingToolCalls,
          turn_index: turnIndex,
          error_code: pendingErrorCode,
          session_kind: sessionKind,
          parent_session_id: parentThreadId,
        },
        options.salt,
      );
      if (options.sinceMs === undefined || Date.parse(errRec.ts) >= options.sinceMs) {
        records.push(errRec);
      }
    }
  }

  return {
    records,
    lastModel: currentModel !== "unknown" ? currentModel : undefined,
  };
}

/**
 * Readonly parser for Codex CLI session transcripts (`~/.codex/sessions/**\/*.jsonl`).
 * PRIVACY RED LINE: Only extracts numeric token counts, model name, timestamp,
 * error code, tool call counts, and hashed session/project IDs.
 */
export async function readCodexRecords(options?: {
  codexDir?: string | null;
  sinceMs?: number;
  salt?: string;
  saltPath?: string;
}): Promise<UsageRecord[]> {
  const files = await listCodexFiles(options?.codexDir);
  if (files.length === 0) {
    return [];
  }
  const salt = options?.salt ?? (await getOrCreateLocalSalt(options?.saltPath));
  const records: UsageRecord[] = [];

  for (const filePath of files) {
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    const fallbackSessionId = basename(filePath, ".jsonl") || "codex-session";
    const parsed = parseCodexLines(content.split("\n"), {
      salt,
      sinceMs: options?.sinceMs,
      fallbackSessionId,
    });
    records.push(...parsed.records);
  }

  return records;
}
