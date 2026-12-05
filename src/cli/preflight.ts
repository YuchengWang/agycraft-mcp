import type { StatusSnapshot } from "../types.js";
import { DEFAULT_DATA_URLS } from "../remote/snapshot-client.js";

export interface PreflightOptions {
  statusUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface PreflightResult {
  ok: boolean;
  exit_code: 0 | 1;
  url: string;
  checked_at: string;
  overall_status: string;
  active_incidents_count: number;
  degraded_surfaces: Array<{ id: string; name: string; status: string }>;
  flagged_sources: Array<{
    id: string;
    http_status: number | string | null;
    error: string | null;
  }>;
  reasons: string[];
  error?: string;
}

export function resolvePreflightStatusUrls(options?: {
  statusUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  if (options?.statusUrl && options.statusUrl.trim().length > 0) {
    return [options.statusUrl.trim()];
  }
  const env = options?.env ?? process.env;
  const statusUrl = env.MODELCRAFT_STATUS_URL?.trim();
  if (statusUrl) {
    return [statusUrl];
  }
  const dataUrl =
    env.AGYCRAFT_DATA_URL?.trim() || env.MODELCRAFT_DATA_URL?.trim();
  if (dataUrl) {
    return [`${dataUrl.replace(/\/+$/, "")}/status.json`];
  }
  return DEFAULT_DATA_URLS.map((base) => `${base}/status.json`);
}

export function resolvePreflightStatusUrl(options?: {
  statusUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  return resolvePreflightStatusUrls(options)[0]!;
}

function isRateOrCapacityError(status: unknown, errorText: unknown): boolean {
  if (status === 429 || status === 503 || status === "429" || status === "503") {
    return true;
  }
  if (typeof errorText === "string" && /\b(429|503)\b/.test(errorText)) {
    return true;
  }
  return false;
}

/**
 * Live cloud preflight guard against ModelCraft status.json.
 * Performs a single parameterless GET with zero user identifiers or credentials.
 * Returns exit_code 0 only when upstream is operational with no active incidents,
 * no degraded surfaces, and no 429/503 source errors.
 */
export async function runPreflight(
  options?: PreflightOptions,
): Promise<PreflightResult> {
  const urls = resolvePreflightStatusUrls(options);
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 5000;
  const checkedAt = new Date().toISOString();

  let data: StatusSnapshot | null = null;
  let hitUrl = urls[0]!;
  let lastError = "No status endpoints configured";

  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchFn(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!resp.ok) {
        lastError = `HTTP ${resp.status} ${resp.statusText || ""}`.trim();
        continue;
      }

      data = (await resp.json()) as StatusSnapshot;
      hitUrl = url;
      break;
    } catch (err) {
      lastError =
        err instanceof Error
          ? err.name === "AbortError"
            ? `Request timed out after ${timeoutMs}ms`
            : err.message
          : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  const url = hitUrl;
  if (!data) {
    return {
      ok: false,
      exit_code: 1,
      url,
      checked_at: checkedAt,
      overall_status: "unknown",
      active_incidents_count: 0,
      degraded_surfaces: [],
      flagged_sources: [],
      reasons: [`Failed to fetch status.json: ${lastError}`],
      error: lastError,
    };
  }

  const reasons: string[] = [];
  const overallStatus =
    typeof data?.overall_status === "string" ? data.overall_status : "unknown";
  if (overallStatus !== "operational") {
    reasons.push(
      `overall_status is "${overallStatus}" (expected "operational")`,
    );
  }

  const incidents = Array.isArray(data?.active_incidents)
    ? data.active_incidents
    : [];
  if (incidents.length > 0) {
    const titles = incidents
      .map((inc) => inc?.title || inc?.id || "unnamed incident")
      .slice(0, 3)
      .join("; ");
    reasons.push(
      `${incidents.length} active incident(s) reported: ${titles}`,
    );
  }

  const surfaces = Array.isArray(data?.surfaces) ? data.surfaces : [];
  const degradedSurfaces = surfaces
    .filter((s) => s && s.status !== "operational")
    .map((s) => ({
      id: String(s.id ?? "unknown"),
      name: String(s.name ?? s.id ?? "unknown"),
      status: String(s.status ?? "unknown"),
    }));
  for (const s of degradedSurfaces) {
    reasons.push(`surface "${s.id}" is "${s.status}"`);
  }

  const sources = Array.isArray(data?.sources_checked)
    ? data.sources_checked
    : [];
  const flaggedSources: Array<{
    id: string;
    http_status: number | string | null;
    error: string | null;
  }> = [];

  for (const src of sources) {
    if (typeof src === "string") {
      if (/\b(429|503)\b/.test(src)) {
        flaggedSources.push({ id: src, http_status: null, error: src });
        reasons.push(`source "${src}" reported 429/503`);
      }
      continue;
    }
    if (src && typeof src === "object") {
      const rec = src as Record<string, unknown>;
      const id = String(rec["id"] ?? rec["url"] ?? "unknown");
      const httpStatus =
        typeof rec["http_status"] === "number" ||
        typeof rec["http_status"] === "string"
          ? rec["http_status"]
          : null;
      const errStr = typeof rec["error"] === "string" ? rec["error"] : null;
      if (isRateOrCapacityError(httpStatus, errStr)) {
        flaggedSources.push({ id, http_status: httpStatus, error: errStr });
        reasons.push(
          `source "${id}" reported ${httpStatus !== null ? `HTTP ${httpStatus}` : errStr ?? "429/503"}`,
        );
      }
    }
  }

  const ok = reasons.length === 0;
  return {
    ok,
    exit_code: ok ? 0 : 1,
    url,
    checked_at: checkedAt,
    overall_status: overallStatus,
    active_incidents_count: incidents.length,
    degraded_surfaces: degradedSurfaces,
    flagged_sources: flaggedSources,
    reasons,
  };
}

export function formatPreflightReport(result: PreflightResult): string {
  const lines: string[] = [
    `agycraft-mcp preflight (${result.url})`,
    "================================================================",
    `Status: ${result.ok ? "[PASS]" : "[FAIL]"} overall_status=${result.overall_status} active_incidents=${result.active_incidents_count}`,
  ];

  if (result.reasons.length > 0) {
    lines.push("Blocking checks:");
    for (const reason of result.reasons) {
      lines.push(`  - ${reason}`);
    }
  } else {
    lines.push("All surfaces operational; no active incidents or 429/503 source errors.");
  }

  return lines.join("\n");
}
