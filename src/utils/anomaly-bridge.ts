import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_ANOMALY_TTFT_MS = 30_000;
export const DEFAULT_ANOMALY_CACHE_MIN_PCT = 30;
export const DEFAULT_ANOMALY_CACHE_MIN_INPUT = 80_000;
export const DEFAULT_ANOMALY_CONSECUTIVE = 2;
export const DEFAULT_ANOMALY_TTL_MS = 10 * 60_000;

export type AnomalyKind = "ttft_spike" | "cache_collapse" | "rate_limit_429";

export interface AnomalyMarker {
  v: 1;
  kind: AnomalyKind;
  reason: string;
  consecutive: number;
  ttft_ms?: number;
  cache_hit_pct?: number;
  total_input_tokens?: number;
  error_code?: string;
  detected_at: number;
  expires_at: number;
}

interface TelemetryState {
  ttftStreak: number;
  cacheStreak: number;
  lastNotifiedAt: number;
  updatedAt: number;
}

export interface AnomalyEvaluationOptions {
  stateDir?: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  notifyFn?: (title: string, body: string) => void;
}

function resolveEnvInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min = 0,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.trunc(n);
}

function resolveStateDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (override && override.trim()) return override.trim();
  const envDir = env.AGY_FAST_STATE_DIR?.trim();
  if (envDir) return envDir;
  return path.join(os.tmpdir(), "agy-fast-polling-guard");
}

/**
 * Matches agy-fast's `resolvePollingSessionKey` (unsalted SHA-256 prefix 16 hex)
 * so both hooks coordinate on the exact same `<sessionKey>.anomaly.json` path.
 */
export function resolveSharedSessionKey(rawPayload: Record<string, unknown>): string {
  const candidates = [
    rawPayload.conversationId,
    rawPayload.conversation_id,
    rawPayload.sessionId,
    rawPayload.session_id,
    rawPayload.transcriptPath,
    rawPayload.transcript_path,
    rawPayload.cwd,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      return createHash("sha256").update(c.trim()).digest("hex").slice(0, 16);
    }
  }
  return "default";
}

function readNonNegativeNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === "string" && val.trim()) {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function extractTtftMs(rawPayload: Record<string, unknown>): number | null {
  const directKeys = ["ttft_ms", "ttftMs", "latency_ms", "latencyMs", "duration_ms", "durationMs"];
  for (const k of directKeys) {
    const v = readNonNegativeNumber(rawPayload[k]);
    if (v !== null) return Math.round(v);
  }
  return null;
}

function defaultNotifySend(title: string, body: string): void {
  try {
    const child = execFile("notify-send", ["-u", "normal", title, body], {
      timeout: 1500,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Never break PostInvocation hook if desktop notification daemon is unavailable
  }
}

export async function evaluateAndWriteAnomaly(
  rawPayload: Record<string, unknown>,
  options: AnomalyEvaluationOptions = {},
): Promise<AnomalyMarker | null> {
  const env = options.env ?? process.env;
  if (env.AGYCRAFT_ANOMALY_BRIDGE?.trim().toLowerCase() === "off") {
    return null;
  }

  const nowMs = options.nowMs ?? Date.now();
  const stateDir = resolveStateDir(options.stateDir, env);
  const sessionKey = resolveSharedSessionKey(rawPayload);
  const telemetryPath = path.join(stateDir, `${sessionKey}.telemetry.json`);
  const anomalyPath = path.join(stateDir, `${sessionKey}.anomaly.json`);

  const ttftThresholdMs = resolveEnvInt(env, "AGYCRAFT_ANOMALY_TTFT_MS", DEFAULT_ANOMALY_TTFT_MS, 1000);
  const cacheMinPct = resolveEnvInt(env, "AGYCRAFT_ANOMALY_CACHE_MIN_PCT", DEFAULT_ANOMALY_CACHE_MIN_PCT, 1);
  const cacheMinInput = resolveEnvInt(
    env,
    "AGYCRAFT_ANOMALY_CACHE_MIN_INPUT",
    DEFAULT_ANOMALY_CACHE_MIN_INPUT,
    1000,
  );
  const consecutiveThreshold = resolveEnvInt(
    env,
    "AGYCRAFT_ANOMALY_CONSECUTIVE",
    DEFAULT_ANOMALY_CONSECUTIVE,
    1,
  );
  const ttlMs = resolveEnvInt(env, "AGYCRAFT_ANOMALY_TTL_MS", DEFAULT_ANOMALY_TTL_MS, 10_000);

  let state: TelemetryState = {
    ttftStreak: 0,
    cacheStreak: 0,
    lastNotifiedAt: 0,
    updatedAt: nowMs,
  };
  try {
    const prevRaw = await readFile(telemetryPath, "utf8");
    const parsed = JSON.parse(prevRaw) as Partial<TelemetryState>;
    if (typeof parsed.updatedAt === "number" && nowMs - parsed.updatedAt <= 2 * 60 * 60_000) {
      state = {
        ttftStreak: typeof parsed.ttftStreak === "number" ? parsed.ttftStreak : 0,
        cacheStreak: typeof parsed.cacheStreak === "number" ? parsed.cacheStreak : 0,
        lastNotifiedAt: typeof parsed.lastNotifiedAt === "number" ? parsed.lastNotifiedAt : 0,
        updatedAt: nowMs,
      };
    }
  } catch {
    // Fresh session telemetry state
  }

  const ttftMs = extractTtftMs(rawPayload);
  const inputTokens = readNonNegativeNumber(rawPayload.input_tokens ?? rawPayload.inputTokens) ?? 0;
  const cacheReadTokens =
    readNonNegativeNumber(rawPayload.cache_read_tokens ?? rawPayload.cacheReadTokens) ?? 0;
  const totalInput = inputTokens + cacheReadTokens;
  const cacheHitPct = totalInput > 0 ? Math.round((cacheReadTokens / totalInput) * 1000) / 10 : null;
  const rawError = rawPayload.error_code ?? rawPayload.errorCode ?? rawPayload.error;
  const errorStr = typeof rawError === "string" ? rawError.trim().toUpperCase() : "";
  const is429 = /\b429\b|RESOURCE_EXHAUSTED|RATE_LIMIT/.test(errorStr);

  if (ttftMs !== null) {
    state.ttftStreak = ttftMs >= ttftThresholdMs ? state.ttftStreak + 1 : 0;
  }
  if (totalInput >= cacheMinInput && cacheHitPct !== null) {
    state.cacheStreak = cacheHitPct < cacheMinPct ? state.cacheStreak + 1 : 0;
  }

  let marker: AnomalyMarker | null = null;
  if (is429) {
    marker = {
      v: 1,
      kind: "rate_limit_429",
      reason: `检测到 429/限流突发，建议暂停并检查 quota 与重试节奏。`,
      consecutive: 1,
      error_code: "429",
      detected_at: nowMs,
      expires_at: nowMs + ttlMs,
    };
  } else if (state.ttftStreak >= consecutiveThreshold && ttftMs !== null) {
    marker = {
      v: 1,
      kind: "ttft_spike",
      reason: `连续 ${state.ttftStreak} 轮 TTFT/耗时偏高（最新 ${Math.round(ttftMs / 1000)}s，阈值 ${Math.round(ttftThresholdMs / 1000)}s）。`,
      consecutive: state.ttftStreak,
      ttft_ms: ttftMs,
      cache_hit_pct: cacheHitPct ?? undefined,
      total_input_tokens: totalInput > 0 ? totalInput : undefined,
      detected_at: nowMs,
      expires_at: nowMs + ttlMs,
    };
  } else if (state.cacheStreak >= consecutiveThreshold && cacheHitPct !== null) {
    marker = {
      v: 1,
      kind: "cache_collapse",
      reason: `连续 ${state.cacheStreak} 轮 KV Cache 命中率偏低（${cacheHitPct}% < ${cacheMinPct}%，输入 ${Math.round(totalInput / 1000)}K tokens）。`,
      consecutive: state.cacheStreak,
      cache_hit_pct: cacheHitPct,
      total_input_tokens: totalInput,
      detected_at: nowMs,
      expires_at: nowMs + ttlMs,
    };
  }

  await mkdir(stateDir, { recursive: true });
  if (marker) {
    await writeFile(anomalyPath, JSON.stringify(marker), { encoding: "utf8", mode: 0o600 });
    const notifyEnabled = env.AGYCRAFT_ANOMALY_NOTIFY?.trim() === "1";
    if (notifyEnabled && (state.lastNotifiedAt === 0 || nowMs - state.lastNotifiedAt >= ttlMs)) {
      state.lastNotifiedAt = nowMs;
      const notify = options.notifyFn ?? defaultNotifySend;
      notify("agycraft 异常暂停提醒", marker.reason);
    }
  } else if (ttftMs !== null || totalInput >= cacheMinInput) {
    // Recovery: clear stale anomaly marker when metrics return healthy
    await unlink(anomalyPath).catch(() => {});
  }

  await writeFile(telemetryPath, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  return marker;
}
