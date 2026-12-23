import { readFile } from "node:fs/promises";
import { getDefaultGeminiTelemetryPath } from "../paths.js";
import {
  type UsageRecord,
  getOrCreateLocalSalt,
  hashSessionId,
  sanitizeUsagePayload,
} from "./agy-hook.js";

export interface ParsedJsonObjectsResult {
  objects: Record<string, unknown>[];
  consumedChars: number;
}

export function parseJsonObjectsWithOffset(content: string): ParsedJsonObjectsResult {
  const objects: Record<string, unknown>[] = [];
  let i = 0;
  let consumedChars = 0;
  const len = content.length;

  while (i < len) {
    const start = content.indexOf("{", i);
    if (start === -1) {
      break;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let j = start; j < len; j++) {
      const ch = content[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }

    if (end === -1) {
      // Truncated trailing object: keep consumedChars before this opening brace
      break;
    }

    const candidate = content.slice(start, end + 1);
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>);
      }
      i = end + 1;
      consumedChars = end + 1;
    } catch {
      // Skip malformed chunk safely and advance past the opening brace
      i = start + 1;
      consumedChars = start + 1;
    }
  }

  return { objects, consumedChars };
}

export function parseJsonObjects(content: string): Record<string, unknown>[] {
  return parseJsonObjectsWithOffset(content).objects;
}

export function extractOtelTimestamp(
  entry: Record<string, unknown>,
  attrs: Record<string, unknown>,
): string | undefined {
  const direct =
    entry["timestamp"] ??
    entry["ts"] ??
    entry["startTime"] ??
    attrs["event.timestamp"];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct.trim();
  }
  const hrTime = entry["hrTime"];
  if (
    Array.isArray(hrTime) &&
    hrTime.length >= 1 &&
    typeof hrTime[0] === "number" &&
    Number.isFinite(hrTime[0])
  ) {
    const nanos =
      hrTime.length >= 2 && typeof hrTime[1] === "number" && Number.isFinite(hrTime[1])
        ? hrTime[1]
        : 0;
    return new Date(hrTime[0] * 1000 + Math.floor(nanos / 1_000_000)).toISOString();
  }
  return undefined;
}

function buildOtelDedupKey(entry: Record<string, unknown>): string | null {
  const attrs = extractOtelAttributes(entry);
  const ts = extractOtelTimestamp(entry, attrs);
  if (!ts) {
    return null;
  }
  const session = String(attrs["session.id"] ?? entry["session_id"] ?? "");
  const model = String(
    attrs["gen_ai.request.model"] ??
      attrs["gen_ai.response.model"] ??
      attrs["model"] ??
      entry["model"] ??
      "",
  ).trim();
  return `${session}|${ts}|${model}`;
}

/**
 * Gemini CLI 0.43+ emits both `gemini_cli.api_response` and
 * `gen_ai.client.inference.operation.details` for the same LLM request with the
 * same timestamp, model, and session ID. Prefer `gemini_cli.api_response`
 * (which carries full thoughts/cache/status breakdown) and drop the duplicate
 * `gen_ai.client.inference.operation.details` entry only when matched.
 */
export function dedupeGeminiOtelEntries(
  entries: Record<string, unknown>[],
): Record<string, unknown>[] {
  const apiResponseKeys = new Set<string>();
  for (const entry of entries) {
    const attrs = extractOtelAttributes(entry);
    if (attrs["event.name"] === "gemini_cli.api_response") {
      const key = buildOtelDedupKey(entry);
      if (key) {
        apiResponseKeys.add(key);
      }
    }
  }
  if (apiResponseKeys.size === 0) {
    return entries;
  }
  return entries.filter((entry) => {
    const attrs = extractOtelAttributes(entry);
    if (attrs["event.name"] === "gen_ai.client.inference.operation.details") {
      const key = buildOtelDedupKey(entry);
      if (key && apiResponseKeys.has(key)) {
        return false;
      }
    }
    return true;
  });
}

export function parseGeminiOtelEntry(
  entry: Record<string, unknown>,
  salt: string,
): UsageRecord | null {
  const attrs = extractOtelAttributes(entry);

  const inputTokens = firstNumber(
    attrs["gen_ai.usage.input_tokens"],
    attrs["input_token_count"],
    attrs["prompt_tokens"],
    entry["input_tokens"],
    entry["prompt_tokens"],
  );
  const outputTokens = firstNumber(
    attrs["gen_ai.usage.output_tokens"],
    attrs["output_token_count"],
    attrs["completion_tokens"],
    entry["output_tokens"],
    entry["completion_tokens"],
  );

  const cacheReadTokens = firstNumber(
    attrs["gen_ai.usage.cache_read_input_tokens"],
    attrs["cache_read_tokens"],
    attrs["cached_content_token_count"],
    entry["cache_read_tokens"],
  );
  const thinkingTokens = firstNumber(
    attrs["gen_ai.usage.thinking_tokens"],
    attrs["thinking_tokens"],
    attrs["thoughts_token_count"],
    entry["thinking_tokens"],
  );

  // Skip non-LLM spans that have no token usage and no error code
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
      ts: extractOtelTimestamp(entry, attrs),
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
      tool_calls: firstNumber(attrs["tool_calls"], entry["tool_calls"]),
      turn_index: firstNumber(attrs["turn_index"], entry["turn_index"]),
      error_code: errorCode,
    },
    salt,
  );
}

/**
 * Readonly parser for Gemini CLI OpenTelemetry outfile (~/.gemini/telemetry_stats.jsonl).
 * Supports both single-line JSONL and Gemini CLI 0.43+ multi-line pretty-printed JSON objects.
 * Deduplicates paired `gemini_cli.api_response` + `gen_ai.client.inference.operation.details` events.
 * PRIVACY RED LINE: Only extracts numeric token counts, model name, timestamp, error code,
 * and hashed session ID. Explicitly ignores any prompt/completion body even if present.
 */
export async function readGeminiOtelRecords(options?: {
  otelPath?: string;
  sinceMs?: number;
  salt?: string;
  saltPath?: string;
}): Promise<UsageRecord[]> {
  const otelPath = options?.otelPath ?? getDefaultGeminiTelemetryPath();
  const salt = options?.salt ?? (await getOrCreateLocalSalt(options?.saltPath));

  let content: string;
  try {
    content = await readFile(otelPath, "utf8");
  } catch {
    return [];
  }

  const records: UsageRecord[] = [];
  for (const entry of dedupeGeminiOtelEntries(parseJsonObjects(content))) {
    const record = parseGeminiOtelEntry(entry, salt);
    if (!record) {
      continue;
    }
    if (options?.sinceMs !== undefined && Date.parse(record.ts) < options.sinceMs) {
      continue;
    }
    records.push(record);
  }

  return records;
}

function extractOtelAttributes(
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const attrs = entry["attributes"];
  if (attrs && typeof attrs === "object" && !Array.isArray(attrs)) {
    return attrs as Record<string, unknown>;
  }
  return {};
}

function firstNumber(...candidates: unknown[]): number {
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
