import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { getUsageLogPath } from "../paths.js";
import {
  type UsageRecord,
  USAGE_RECORD_WHITELIST_KEYS,
  getOrCreateLocalSalt,
  hashProjectPath,
  hashSessionId,
  resetSaltCache,
  sanitizeAuthMode,
  sanitizeErrorCode,
  sanitizeModelName,
  sanitizeUsagePayload,
} from "../privacy.js";

export {
  type UsageRecord,
  USAGE_RECORD_WHITELIST_KEYS,
  getOrCreateLocalSalt,
  hashProjectPath,
  hashSessionId,
  resetSaltCache,
  sanitizeAuthMode,
  sanitizeErrorCode,
  sanitizeModelName,
  sanitizeUsagePayload,
};

export async function appendUsageRecord(
  rawPayload: Record<string, unknown>,
  options?: { logPath?: string; saltPath?: string },
): Promise<UsageRecord> {
  const logPath = options?.logPath ?? getUsageLogPath();
  const salt = await getOrCreateLocalSalt(options?.saltPath);
  const record = sanitizeUsagePayload(rawPayload, salt);
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, `${JSON.stringify(record)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return record;
}

export async function readUsageRecords(options?: {
  logPath?: string;
  sinceMs?: number;
  product?: "agy" | "gemini-cli" | "api" | "web" | "all";
  salt?: string;
  saltPath?: string;
}): Promise<UsageRecord[]> {
  const logPath = options?.logPath ?? getUsageLogPath();
  let content: string;
  try {
    content = await readFile(logPath, "utf8");
  } catch {
    return [];
  }

  const salt = options?.salt ?? (await getOrCreateLocalSalt(options?.saltPath));
  const records: UsageRecord[] = [];
  const lines = content.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      // Re-validate strictly on read as well
      const safe = sanitizeUsagePayload(parsed, salt);
      if (options?.sinceMs !== undefined && Date.parse(safe.ts) < options.sinceMs) {
        continue;
      }
      if (
        options?.product &&
        options.product !== "all" &&
        safe.product !== options.product
      ) {
        continue;
      }
      records.push(safe);
    } catch {
      // Skip malformed JSONL lines safely
    }
  }

  return records;
}
