import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  getOrCreateLocalSalt,
  hashProjectPath,
  hashSessionId,
  sanitizeErrorCode,
  sanitizeModelName,
  sanitizeUsagePayload,
  type UsageRecord,
} from "../privacy.js";

export function getDefaultClaudeProjectsDir(): string {
  return join(homedir(), ".claude", "projects");
}

/**
 * Recursively discovers `.jsonl` session files under `~/.claude/projects/` (or a custom `claudeDir`).
 * Skips non-jsonl files and returns an empty array if the directory does not exist.
 */
export async function listClaudeCodeFiles(
  claudeDir?: string | null,
): Promise<string[]> {
  if (claudeDir === null) {
    return [];
  }
  const rootDir = claudeDir ?? getDefaultClaudeProjectsDir();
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

function countToolUseBlocks(content: unknown): number {
  if (!Array.isArray(content)) {
    return 0;
  }
  let count = 0;
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as Record<string, unknown>).type === "tool_use"
    ) {
      count += 1;
    }
  }
  return count;
}

function hasToolResultError(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (b.type === "tool_result" && b.is_error === true) {
        return true;
      }
    }
  }
  return false;
}

interface PendingAssistantEntry {
  orderKey: string;
  ts: unknown;
  sessionId: string;
  cwd: string | null;
  isSidechain: boolean;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolCalls: number;
  errorCode: string | null;
}

/**
 * Parses Claude Code JSONL lines into whitelisted `UsageRecord` items.
 * Deduplicates `type === "assistant"` entries by `message.id || requestId`,
 * keeping only the last/final entry per message/request so streaming chunks
 * are never double-counted.
 */
export function parseClaudeCodeLines(
  lines: string[],
  options: {
    salt: string;
    sinceMs?: number;
    fallbackSessionId?: string;
  },
): UsageRecord[] {
  const assistantByKey = new Map<string, PendingAssistantEntry>();
  const standaloneErrors: PendingAssistantEntry[] = [];
  let lastAssistantKey: string | null = null;
  let fallbackSessionId = options.fallbackSessionId ?? "claude-code-session";
  let fallbackCwd: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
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
    const sessionId =
      typeof entry.sessionId === "string" && entry.sessionId.trim().length > 0
        ? entry.sessionId.trim()
        : fallbackSessionId;
    fallbackSessionId = sessionId;

    const cwd: string | null =
      typeof entry.cwd === "string" && entry.cwd.trim().length > 0
        ? entry.cwd.trim()
        : fallbackCwd;
    if (cwd) {
      fallbackCwd = cwd;
    }

    const isSidechain = entry.isSidechain === true;
    const msg =
      entry.message && typeof entry.message === "object" && !Array.isArray(entry.message)
        ? (entry.message as Record<string, unknown>)
        : null;

    if (entryType === "assistant") {
      const msgId = msg && typeof msg.id === "string" && msg.id.trim().length > 0 ? msg.id.trim() : "";
      const reqId = typeof entry.requestId === "string" && entry.requestId.trim().length > 0 ? entry.requestId.trim() : "";
      const dedupKey = msgId || reqId || `__line_${i}`;

      const usage =
        msg?.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)
          ? (msg.usage as Record<string, unknown>)
          : {};

      const rawInput = toNonNegInt(usage.input_tokens);
      const cacheCreation = toNonNegInt(usage.cache_creation_input_tokens);
      const cacheRead = toNonNegInt(usage.cache_read_input_tokens);
      const outputTokens = toNonNegInt(usage.output_tokens);
      const thinkingTokens = toNonNegInt(usage.thinking_tokens);
      const toolCalls = countToolUseBlocks(msg?.content);

      let errorCode: string | null = null;
      if (entry.isApiErrorMessage === true) {
        const rawErr = entry.apiErrorStatus ?? entry.error ?? "API_ERROR";
        errorCode = sanitizeErrorCode(rawErr);
      }

      if (
        rawInput === 0 &&
        cacheCreation === 0 &&
        cacheRead === 0 &&
        outputTokens === 0 &&
        toolCalls === 0 &&
        errorCode === null
      ) {
        continue;
      }

      assistantByKey.set(dedupKey, {
        orderKey: dedupKey,
        ts: entry.timestamp ?? entry.ts,
        sessionId,
        cwd,
        isSidechain,
        model: sanitizeModelName(msg?.model ?? entry.model ?? "unknown"),
        inputTokens: rawInput + cacheCreation,
        cacheReadTokens: cacheRead,
        outputTokens,
        thinkingTokens,
        toolCalls,
        errorCode,
      });
      lastAssistantKey = dedupKey;
      continue;
    }

    if (entryType === "user") {
      const isApiErr = entry.isApiErrorMessage === true;
      const isToolErr = hasToolResultError(msg?.content);
      if (!isApiErr && !isToolErr) {
        continue;
      }

      const errorCode = isApiErr
        ? sanitizeErrorCode(entry.apiErrorStatus ?? entry.error ?? "API_ERROR")
        : "TOOL_ERROR";

      if (isApiErr) {
        standaloneErrors.push({
          orderKey: `__user_err_${i}`,
          ts: entry.timestamp ?? entry.ts,
          sessionId,
          cwd,
          isSidechain,
          model: sanitizeModelName(msg?.model ?? entry.model ?? "unknown"),
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          toolCalls: 0,
          errorCode,
        });
      } else if (lastAssistantKey) {
        const prev = assistantByKey.get(lastAssistantKey);
        if (prev && !prev.errorCode) {
          prev.errorCode = errorCode;
        }
      } else {
        standaloneErrors.push({
          orderKey: `__tool_err_${i}`,
          ts: entry.timestamp ?? entry.ts,
          sessionId,
          cwd,
          isSidechain,
          model: "unknown",
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          toolCalls: 0,
          errorCode,
        });
      }
    }
  }

  const allEntries = [...assistantByKey.values(), ...standaloneErrors];
  const records: UsageRecord[] = [];
  let turnIndex = 0;

  for (const item of allEntries) {
    turnIndex += 1;
    const record = sanitizeUsagePayload(
      {
        ts: item.ts,
        provider: "anthropic",
        product: "claude-code",
        session_hash: hashSessionId(item.sessionId, options.salt),
        project_hash: item.cwd ? hashProjectPath(item.cwd, options.salt) : null,
        model: item.model,
        input_tokens: item.inputTokens,
        cache_read_tokens: item.cacheReadTokens,
        output_tokens: item.outputTokens,
        thinking_tokens: item.thinkingTokens,
        context_used_pct: null,
        tool_calls: item.toolCalls,
        turn_index: turnIndex,
        error_code: item.errorCode,
        session_kind: item.isSidechain ? "user_subagent" : "parent",
      },
      options.salt,
    );

    if (options.sinceMs !== undefined && Date.parse(record.ts) < options.sinceMs) {
      continue;
    }
    records.push(record);
  }

  return records;
}

/**
 * Readonly parser for Claude Code session transcripts (`~/.claude/projects/**\/*.jsonl`).
 * PRIVACY RED LINE: Only extracts numeric token counts, model name, timestamp,
 * error code, tool call counts, and hashed session/project IDs.
 */
export async function readClaudeCodeRecords(options?: {
  claudeDir?: string | null;
  sinceMs?: number;
  salt?: string;
  saltPath?: string;
}): Promise<UsageRecord[]> {
  const files = await listClaudeCodeFiles(options?.claudeDir);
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
    const fallbackSessionId = basename(filePath, ".jsonl") || "claude-code-session";
    const parsed = parseClaudeCodeLines(content.split("\n"), {
      salt,
      sinceMs: options?.sinceMs,
      fallbackSessionId,
    });
    records.push(...parsed);
  }

  return records;
}
