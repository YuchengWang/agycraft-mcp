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
  cachedPkgVersion = "0.2.3";
  return cachedPkgVersion;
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
