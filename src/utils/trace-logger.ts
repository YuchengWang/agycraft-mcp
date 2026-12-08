import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getCacheDir } from "../paths.js";

const DEFAULT_RETENTION_DAYS = 14;
const TRACE_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

let lastCleanupMs = 0;

export function getTraceDir(): string {
  const override = process.env.AGYCRAFT_TRACE_DIR;
  if (override && override.trim().length > 0) {
    return resolve(override.trim());
  }
  return join(getCacheDir(), "traces");
}

export function formatShanghaiDate(tsMs: number = Date.now()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs).toISOString().slice(0, 10);
  }
}

export async function cleanupOldTraces(
  traceDir: string,
  nowMs: number = Date.now(),
  retentionDays: number = DEFAULT_RETENTION_DAYS,
): Promise<void> {
  try {
    const entries = await readdir(traceDir, { withFileTypes: true });
    const cutoffMs = nowMs - retentionDays * 86_400_000;
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = TRACE_FILENAME_RE.exec(entry.name);
      if (!match?.[1]) {
        continue;
      }
      const fileDateMs = Date.parse(`${match[1]}T00:00:00+08:00`);
      if (!Number.isNaN(fileDateMs) && fileDateMs < cutoffMs) {
        await unlink(join(traceDir, entry.name)).catch(() => {});
      }
    }
  } catch {
    // Silent failure: trace cleanup must never impact hook execution
  }
}

export async function appendTraceEvent(
  event: Record<string, unknown>,
  options?: {
    traceDir?: string;
    nowMs?: number;
    skipCleanup?: boolean;
  },
): Promise<void> {
  const nowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : typeof event.ts === "number" && Number.isFinite(event.ts)
        ? event.ts
        : Date.now();
  const dir = options?.traceDir ? resolve(options.traceDir) : getTraceDir();
  const dateStr = formatShanghaiDate(nowMs);
  const filePath = join(dir, `${dateStr}.jsonl`);

  const payload: Record<string, unknown> = {
    ts: nowMs,
    source: "agycraft",
    ...event,
  };

  try {
    await mkdir(dir, { recursive: true });
    await appendFile(filePath, `${JSON.stringify(payload)}\n`, "utf8");
    if (!options?.skipCleanup && nowMs - lastCleanupMs >= CLEANUP_INTERVAL_MS) {
      lastCleanupMs = nowMs;
      await cleanupOldTraces(dir, nowMs);
    }
  } catch {
    // Silent failure: trace logging must never fail hooks
  }
}
