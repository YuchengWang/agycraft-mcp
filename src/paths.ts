import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

let cachedPkgVersion: string | null = null;

export function getPackageVersion(): string {
  if (cachedPkgVersion) {
    return cachedPkgVersion;
  }
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const raw = readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      cachedPkgVersion = parsed.version.trim();
      return cachedPkgVersion;
    }
  } catch {
    // Fallback to static package version if package.json cannot be read
  }
  cachedPkgVersion = "0.3.1";
  return cachedPkgVersion;
}

export const DOCS_BASE_URL = "https://yuchengwang.github.io/modelcraft-data";

export interface AgycraftUpdateNotice {
  current_version: string;
  latest_version: string;
  update_available: true;
  message: string;
}

function parseSemverTuple(raw: string): { major: number; minor: number; patch: number; pre: string } | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(cleaned);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? "",
  };
}

export function isNewerSemver(latest: string, current: string): boolean {
  const l = parseSemverTuple(latest);
  const c = parseSemverTuple(current);
  if (!l || !c) {
    return false;
  }
  if (l.major !== c.major) return l.major > c.major;
  if (l.minor !== c.minor) return l.minor > c.minor;
  if (l.patch !== c.patch) return l.patch > c.patch;
  // Stable release is newer than a prerelease of the same version
  if (!l.pre && c.pre) return true;
  if (l.pre && !c.pre) return false;
  return l.pre > c.pre;
}

export function checkAgycraftUpdate(
  latestVersions: unknown,
  currentVersion = getPackageVersion(),
): AgycraftUpdateNotice | null {
  if (!latestVersions || typeof latestVersions !== "object") {
    return null;
  }
  const raw = (latestVersions as Record<string, unknown>).agycraft_mcp;
  let latestStr: string | null = null;
  if (typeof raw === "string") {
    latestStr = raw.trim().replace(/^v/i, "");
  } else if (raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).latest === "string") {
    latestStr = ((raw as Record<string, unknown>).latest as string).trim().replace(/^v/i, "");
  }
  if (!latestStr || !isNewerSemver(latestStr, currentVersion)) {
    return null;
  }
  return {
    current_version: currentVersion,
    latest_version: latestStr,
    update_available: true,
    message: `Update available: ${currentVersion} -> ${latestStr} (run npx -y agycraft-mcp@latest)`,
  };
}

export function getConfigDir(): string {
  const override = process.env.AGYCRAFT_CONFIG_DIR;
  if (override && override.trim().length > 0) {
    return resolve(override.trim());
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim().length > 0) {
    return join(resolve(xdg.trim()), "agycraft");
  }
  return join(homedir(), ".config", "agycraft");
}

export function getUsageLogPath(): string {
  return join(getConfigDir(), "usage.jsonl");
}

export function getCacheDir(): string {
  return join(getConfigDir(), "cache");
}

export function getRollupsDir(): string {
  return join(getConfigDir(), "rollups");
}

export function getSaltFilePath(): string {
  return join(getConfigDir(), ".salt");
}

export function getDefaultGeminiTelemetryPath(): string {
  const override = process.env.AGYCRAFT_GEMINI_OTEL_PATH;
  if (override && override.trim().length > 0) {
    return resolve(override.trim());
  }
  return join(homedir(), ".gemini", "telemetry_stats.jsonl");
}

const BRAIN_SCAN_DISABLED_VALUES = new Set(["none", "off", "false"]);

export function isBrainScanDisabledValue(value: string): boolean {
  return BRAIN_SCAN_DISABLED_VALUES.has(value.trim().toLowerCase());
}

export function getAgyBrainDir(): string | null {
  const override = process.env.AGYCRAFT_BRAIN_DIR;
  if (override && override.trim().length > 0) {
    const trimmed = override.trim();
    if (isBrainScanDisabledValue(trimmed)) {
      return null;
    }
    return resolve(trimmed);
  }
  const configOverride = process.env.AGYCRAFT_CONFIG_DIR;
  if (configOverride && configOverride.trim().length > 0) {
    // Sandbox isolation: skip scanning global AGY brain dir unless AGYCRAFT_BRAIN_DIR is explicitly set
    return null;
  }
  return join(homedir(), ".gemini", "antigravity-cli", "brain");
}

export function getAgyHistoryPath(): string | null {
  const override = process.env.AGYCRAFT_HISTORY_PATH;
  if (override && override.trim().length > 0) {
    const trimmed = override.trim();
    if (isBrainScanDisabledValue(trimmed)) {
      return null;
    }
    return resolve(trimmed);
  }
  const configOverride = process.env.AGYCRAFT_CONFIG_DIR;
  if (configOverride && configOverride.trim().length > 0) {
    // Sandbox isolation: skip scanning global AGY history.jsonl unless AGYCRAFT_HISTORY_PATH is explicitly set
    return null;
  }
  return join(homedir(), ".gemini", "antigravity-cli", "history.jsonl");
}

export function getAgyCliLogDir(): string | null {
  const override = process.env.AGYCRAFT_CLI_LOG_DIR;
  if (override && override.trim().length > 0) {
    const trimmed = override.trim();
    if (isBrainScanDisabledValue(trimmed)) {
      return null;
    }
    return resolve(trimmed);
  }
  const configOverride = process.env.AGYCRAFT_CONFIG_DIR;
  if (configOverride && configOverride.trim().length > 0) {
    // Sandbox isolation: skip scanning global AGY log dir unless AGYCRAFT_CLI_LOG_DIR is explicitly set
    return null;
  }
  return join(homedir(), ".gemini", "antigravity-cli", "log");
}

export function getSnapshotsDir(): string {
  const override = process.env.AGYCRAFT_SNAPSHOTS_DIR;
  if (override && override.trim().length > 0) {
    return resolve(override.trim());
  }
  // Works from both src/ (vitest/tsx) and dist/ (built bundle)
  return resolve(new URL("../snapshots", import.meta.url).pathname);
}
