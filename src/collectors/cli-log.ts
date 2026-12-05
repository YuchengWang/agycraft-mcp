import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { normalizeModelId } from "../analyzers/token-window.js";
import { getAgyCliLogDir, isBrainScanDisabledValue } from "../paths.js";
import {
  type UsageRecord,
  getOrCreateLocalSalt,
  sanitizeUsagePayload,
} from "../privacy.js";
import type { AuthMode, ChannelsSnapshot } from "../types.js";
import { ChannelRegistry, loadBundledChannelRegistry } from "./channel-registry.js";

export interface CliLogAuthEvent {
  tsMs: number;
  authMode: AuthMode;
  channelId?: string;
  source: "apply_auth_result" | "endpoint_match" | "daily_cloudcode" | "aiplatform" | string;
  modelHint?: string;
}

export interface CollectCliLogOptions {
  cliLogDir?: string | null;
  sinceMs?: number;
  nowMs?: number;
  salt?: string;
  saltPath?: string;
  fallbackAuthMode?: AuthMode;
  hasMixedAuth?: boolean;
  registry?: ChannelRegistry;
  channelsSnapshot?: ChannelsSnapshot;
}

export interface CliLogCollection {
  authEvents: CliLogAuthEvent[];
  backgroundRecords: UsageRecord[];
  filesScanned: number;
}

function resolveCliLogDir(explicit: string | null | undefined): string | null {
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
  return getAgyCliLogDir();
}

function buildLocalTimestampMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms = 0,
): number | null {
  const date = new Date(year, month - 1, day, hour, minute, second, ms);
  const ts = date.getTime();
  if (
    Number.isNaN(ts) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }
  return ts;
}

function parseFractionalMs(frac: string | undefined): number {
  if (!frac) {
    return 0;
  }
  return Number(frac.slice(0, 3).padEnd(3, "0"));
}

export function extractCliLogTimestampMs(
  line: string,
  fallbackYear?: number,
  referenceMs?: number,
): number | null {
  // 1. Highest priority: glog line prefix (e.g. I1204 12:34:56.789012 ...), taking precedence over body timestamps like "new expiry=..."
  const glogMatch = line.match(
    /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/,
  );
  if (glogMatch) {
    const baseYear = fallbackYear ?? new Date(referenceMs ?? Date.now()).getFullYear();
    const month = Number(glogMatch[1]);
    const day = Number(glogMatch[2]);
    const hour = Number(glogMatch[3]);
    const minute = Number(glogMatch[4]);
    const second = Number(glogMatch[5]);
    const ms = parseFractionalMs(glogMatch[6]);

    const candidate = buildLocalTimestampMs(baseYear, month, day, hour, minute, second, ms);
    if (candidate !== null) {
      if (referenceMs !== undefined && candidate > referenceMs + 86_400_000) {
        const prevYearCandidate = buildLocalTimestampMs(
          baseYear - 1,
          month,
          day,
          hour,
          minute,
          second,
          ms,
        );
        if (prevYearCandidate !== null) {
          return prevYearCandidate;
        }
      }
      return candidate;
    }
  }

  // 2. ISO-8601 timestamp with explicit timezone offset (e.g. 2026-12-01T12:34:56.789Z or 2026-12-01T12:34:56+08:00)
  const isoMatch = line.match(
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/,
  );
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  // 3. YYYY-MM-DD[T ]HH:MM:SS(.fff) (including '/'), preserving explicit offset or parsing as local time
  const dateTimeMatch = line.match(
    /\b(\d{4})[/-](\d{2})[/-](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:\s*(Z|[+-]\d{2}:?\d{2}))?/,
  );
  if (dateTimeMatch) {
    const year = Number(dateTimeMatch[1]);
    const month = Number(dateTimeMatch[2]);
    const day = Number(dateTimeMatch[3]);
    const hour = Number(dateTimeMatch[4]);
    const minute = Number(dateTimeMatch[5]);
    const second = Number(dateTimeMatch[6]);
    const frac = dateTimeMatch[7];
    const tz = dateTimeMatch[8];

    if (tz) {
      const normalizedTz =
        tz === "Z" || tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
      const fracPart = frac ? `.${frac.slice(0, 3).padEnd(3, "0")}` : "";
      const normalized = `${dateTimeMatch[1]}-${dateTimeMatch[2]}-${dateTimeMatch[3]}T${dateTimeMatch[4]}:${dateTimeMatch[5]}:${dateTimeMatch[6]}${fracPart}${normalizedTz}`;
      const parsed = Date.parse(normalized);
      if (!Number.isNaN(parsed)) {
        return parsed;
      }
    } else {
      const localTs = buildLocalTimestampMs(
        year,
        month,
        day,
        hour,
        minute,
        second,
        parseFractionalMs(frac),
      );
      if (localTs !== null) {
        return localTs;
      }
    }
  }

  return null;
}

function mapCliAuthMethod(raw: string, registry: ChannelRegistry): { authMode: AuthMode; channelId: string } | null {
  const matched = registry.matchLogAuthMethod(raw);
  if (!matched) {
    return null;
  }
  return {
    authMode: registry.toLegacyAuthMode(matched.channelId),
    channelId: matched.channelId,
  };
}

export function resolveAuthModeFromCliLogs(
  authEvents: CliLogAuthEvent[],
  tsMs: number,
  options: {
    fallbackAuthMode?: AuthMode;
    hasMixedAuth?: boolean;
  } = {},
): AuthMode {
  const maxStaleMs = 12 * 3600_000;
  let latestBefore: CliLogAuthEvent | null = null;
  for (let i = authEvents.length - 1; i >= 0; i -= 1) {
    const ev = authEvents[i]!;
    if (ev.tsMs <= tsMs) {
      if (tsMs - ev.tsMs <= maxStaleMs) {
        latestBefore = ev;
      }
      break;
    }
  }
  if (latestBefore) {
    return latestBefore.authMode;
  }

  if (options.hasMixedAuth) {
    // Under mixed auth without cli-*.log coverage for this interval, avoid misattributing consumer traffic to GCP
    return "unknown";
  }
  return options.fallbackAuthMode ?? "unknown";
}

interface PendingMonitorCall {
  tsMs: number;
  inputChars: number;
  model: string;
}

/**
 * Strictly read-only, zero-PII collector for AGY cli-*.log files.
 * - Never captures or retains emails, GCP project IDs, prompts, arguments, or file paths.
 * - Extracts runtime auth channel switches (consumer/daily-cloudcode-pa vs gcp/aiplatform)
 *   and estimates lightweight llm_monitor.go background calls by character length.
 */
export async function collectCliLogSignals(
  options?: CollectCliLogOptions,
): Promise<CliLogCollection> {
  const cliLogDir = resolveCliLogDir(options?.cliLogDir);
  if (cliLogDir === null) {
    return { authEvents: [], backgroundRecords: [], filesScanned: 0 };
  }

  let fileNames: string[] = [];
  try {
    const entries = await readdir(cliLogDir, { withFileTypes: true });
    fileNames = entries
      .filter((e) => e.isFile() && /^cli-.*\.log$/i.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return { authEvents: [], backgroundRecords: [], filesScanned: 0 };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const sinceMs = options?.sinceMs;
  const salt = options?.salt ?? (await getOrCreateLocalSalt(options?.saltPath));
  const registry =
    options?.registry ??
    (options?.channelsSnapshot
      ? ChannelRegistry.fromSnapshot(options.channelsSnapshot)
      : loadBundledChannelRegistry());

  const authEvents: CliLogAuthEvent[] = [];
  const pendingBackground: Array<{
    tsMs: number;
    fileName: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    turnIndex: number;
  }> = [];

  let filesScanned = 0;

  for (const fileName of fileNames) {
    const filePath = join(cliLogDir, fileName);
    let st;
    try {
      st = await stat(filePath);
    } catch {
      continue;
    }

    if (sinceMs !== undefined && st.mtimeMs < sinceMs - 86_400_000) {
      continue;
    }

    let rawText: string;
    try {
      rawText = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    filesScanned += 1;

    const fileDateMatch = fileName.match(/^cli-(\d{4})(\d{2})(\d{2})/i);
    const fallbackYear = fileDateMatch?.[1]
      ? Number(fileDateMatch[1])
      : new Date(st.mtimeMs).getFullYear();

    let lastLineTsMs = st.mtimeMs;
    let pendingTsMs: number | null = null;
    let pendingInputChars = 0;
    let pendingModel: string | null = null;
    let bgTurnIndex = 0;

    for (const line of rawText.split("\n")) {
      if (!line.trim()) {
        continue;
      }

      const lineTs = extractCliLogTimestampMs(line, fallbackYear, st.mtimeMs);
      if (lineTs !== null) {
        lastLineTsMs = lineTs;
      }
      const effectiveTs = lineTs ?? lastLineTsMs;

      // 1. Auth channel signals (strictly zero PII — never capture email= or projects/<id>)
      if (line.includes("applyAuthResult")) {
        const authMatch = line.match(/\bauthMethod=([a-zA-Z0-9_-]+)/i);
        if (authMatch?.[1]) {
          const mapped = mapCliAuthMethod(authMatch[1], registry);
          if (mapped) {
            authEvents.push({
              tsMs: effectiveTs,
              authMode: mapped.authMode,
              channelId: mapped.channelId,
              source: "apply_auth_result",
            });
          }
        }
      }

      const matchedEndpointChannel = registry.matchEndpoint(line);
      if (matchedEndpointChannel) {
        const modelMatch = line.match(
          /\/models\/([a-zA-Z0-9._:@-]+)/,
        );
        const modelHint = modelMatch?.[1]
          ? normalizeModelId(modelMatch[1])
          : undefined;
        authEvents.push({
          tsMs: effectiveTs,
          authMode: registry.toLegacyAuthMode(matchedEndpointChannel.channelId),
          channelId: matchedEndpointChannel.channelId,
          source: "endpoint_match",
          ...(modelHint ? { modelHint } : {}),
        });
      }

      // 2. llm_monitor.go background lightweight calls
      const trajMatch = line.match(/Trajectory formatted,\s*length:\s*(\d+)/i);
      if (trajMatch?.[1]) {
        pendingTsMs = effectiveTs;
        pendingInputChars = Number(trajMatch[1]);
        pendingModel = pendingModel ?? "MODEL_TIER_FLASH_LITE";
      }

      const callingMatch = line.match(/Calling LLM\s*\(\s*model:\s*([^)\s]+)/i);
      if (callingMatch?.[1]) {
        pendingTsMs = pendingTsMs ?? effectiveTs;
        pendingModel = callingMatch[1];
      }

      const respMatch = line.match(/LLM response received,\s*length:\s*(\d+)/i);
      if (respMatch?.[1]) {
        const outputChars = Number(respMatch[1]);
        const inputChars = pendingInputChars;
        const rawModel = pendingModel ?? "MODEL_TIER_FLASH_LITE";
        const eventTs = pendingTsMs ?? effectiveTs;
        pendingTsMs = null;
        pendingInputChars = 0;
        pendingModel = null;

        if (eventTs <= nowMs + 60_000 && (sinceMs === undefined || eventTs >= sinceMs)) {
          const inputTokens =
            inputChars > 0 ? Math.max(1, Math.round(inputChars / 4)) : 0;
          const outputTokens =
            outputChars > 0 ? Math.max(1, Math.round(outputChars / 4)) : 0;
          if (inputTokens > 0 || outputTokens > 0) {
            bgTurnIndex += 1;
            pendingBackground.push({
              tsMs: eventTs,
              fileName,
              model: normalizeModelId(rawModel),
              inputTokens,
              outputTokens,
              turnIndex: bgTurnIndex,
            });
          }
        }
      }
    }
  }

  authEvents.sort((a, b) => a.tsMs - b.tsMs);

  const backgroundRecords: UsageRecord[] = pendingBackground.map((bg) => {
    const resolvedAuth = resolveAuthModeFromCliLogs(authEvents, bg.tsMs, {
      fallbackAuthMode: options?.fallbackAuthMode,
      hasMixedAuth: options?.hasMixedAuth,
    });
    return sanitizeUsagePayload(
      {
        ts: new Date(bg.tsMs).toISOString(),
        provider: "antigravity",
        product: "agy",
        session_id: `cli-log-monitor:${bg.fileName}`,
        model: bg.model,
        input_tokens: bg.inputTokens,
        cache_read_tokens: 0,
        output_tokens: bg.outputTokens,
        thinking_tokens: 0,
        tool_calls: 0,
        turn_index: bg.turnIndex,
        project_hash: null,
        auth_mode: resolvedAuth,
        data_quality: "estimated_from_cli_log",
        session_kind: "agy_monitor",
      },
      salt,
    );
  });

  return {
    authEvents,
    backgroundRecords,
    filesScanned,
  };
}
