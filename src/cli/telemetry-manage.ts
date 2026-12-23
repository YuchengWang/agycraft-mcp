import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getDefaultGeminiTelemetryPath } from "../paths.js";

export type TelemetryAction = "enable" | "disable" | "status";
export type TelemetryStatus =
  | "enabled"
  | "updated"
  | "unchanged"
  | "disabled"
  | "already_disabled"
  | "not_found"
  | "active"
  | "inactive"
  | "error";

export interface TelemetryConfig {
  enabled: boolean;
  target: "local";
  otlpEndpoint: "";
  logPrompts: false;
  outfile: string;
}

export interface TelemetryEnableOptions {
  settingsPath?: string;
  homeDir?: string;
  outfile?: string;
  dryRun?: boolean;
}

export interface TelemetryDisableOptions {
  settingsPath?: string;
  homeDir?: string;
  dryRun?: boolean;
}

export interface TelemetryStatusOptions {
  settingsPath?: string;
  homeDir?: string;
}

export interface TelemetryManageResult {
  action: TelemetryAction;
  dry_run: boolean;
  path: string;
  exists: boolean;
  enabled: boolean;
  safe: boolean;
  log_prompts_safe: boolean;
  outfile: string | null;
  status: TelemetryStatus;
  message: string;
  telemetry?: Record<string, unknown> | null;
  error?: string;
  ok: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveTelemetrySettingsPath(options?: {
  settingsPath?: string;
  homeDir?: string;
}): string {
  if (options?.settingsPath && options.settingsPath.trim().length > 0) {
    return resolve(options.settingsPath.trim());
  }
  const home = options?.homeDir ?? homedir();
  return join(home, ".gemini", "settings.json");
}

function expandLeadingTilde(rawPath: string, homeDir?: string): string {
  const home = homeDir ?? homedir();
  if (rawPath === "~") {
    return resolve(home);
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

export function resolveTelemetryOutfile(outfile?: string, homeDir?: string): string {
  if (outfile && outfile.trim().length > 0) {
    return expandLeadingTilde(outfile.trim(), homeDir);
  }
  const envOverride = process.env.AGYCRAFT_GEMINI_OTEL_PATH;
  if (envOverride && envOverride.trim().length > 0) {
    return getDefaultGeminiTelemetryPath();
  }
  return join(homeDir ?? homedir(), ".gemini", "telemetry_stats.jsonl");
}

export function buildSafeTelemetryConfig(options?: {
  outfile?: string;
  homeDir?: string;
}): TelemetryConfig {
  return {
    enabled: true,
    target: "local",
    otlpEndpoint: "",
    logPrompts: false,
    outfile: resolveTelemetryOutfile(options?.outfile, options?.homeDir),
  };
}

async function readSettingsJson(
  filePath: string,
): Promise<{ exists: boolean; data: Record<string, unknown> } | { exists: true; error: string }> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { exists: false, data: {} };
    }
    return {
      exists: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (raw.trim().length === 0) {
    return { exists: true, data: {} };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        error: "settings.json root must be a JSON object.",
      };
    }
    return { exists: true, data: parsed };
  } catch (err) {
    return {
      exists: true,
      error: `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function writeSettingsJson(
  filePath: string,
  data: Record<string, unknown>,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export async function runTelemetryEnable(
  options?: TelemetryEnableOptions,
): Promise<TelemetryManageResult> {
  const dryRun = Boolean(options?.dryRun);
  const settingsPath = resolveTelemetrySettingsPath({
    settingsPath: options?.settingsPath,
    homeDir: options?.homeDir,
  });

  const loaded = await readSettingsJson(settingsPath);
  if ("error" in loaded) {
    return {
      action: "enable",
      dry_run: dryRun,
      path: settingsPath,
      exists: loaded.exists,
      enabled: false,
      safe: false,
      log_prompts_safe: false,
      outfile: null,
      status: "error",
      message: loaded.error,
      error: loaded.error,
      ok: false,
    };
  }

  const root = structuredClone(loaded.data);
  const rawTelemetry = root["telemetry"];
  if (rawTelemetry !== undefined && !isPlainObject(rawTelemetry)) {
    const errMsg = "`telemetry` field must be a JSON object.";
    return {
      action: "enable",
      dry_run: dryRun,
      path: settingsPath,
      exists: loaded.exists,
      enabled: false,
      safe: false,
      log_prompts_safe: false,
      outfile: null,
      status: "error",
      message: errMsg,
      error: errMsg,
      ok: false,
    };
  }

  const safeConfig = buildSafeTelemetryConfig({
    outfile: options?.outfile,
    homeDir: options?.homeDir,
  });

  if (rawTelemetry === undefined) {
    root["telemetry"] = safeConfig;
    if (!dryRun) {
      await writeSettingsJson(settingsPath, root);
    }
    return {
      action: "enable",
      dry_run: dryRun,
      path: settingsPath,
      exists: loaded.exists,
      enabled: true,
      safe: true,
      log_prompts_safe: true,
      outfile: safeConfig.outfile,
      status: "enabled",
      message: `Enabled privacy-safe local telemetry in ${settingsPath} (logPrompts=false).`,
      telemetry: safeConfig as unknown as Record<string, unknown>,
      ok: true,
    };
  }

  const nextTelemetry: Record<string, unknown> = {
    ...rawTelemetry,
    enabled: safeConfig.enabled,
    target: safeConfig.target,
    otlpEndpoint: safeConfig.otlpEndpoint,
    logPrompts: safeConfig.logPrompts,
    outfile: safeConfig.outfile,
  };

  const changed =
    rawTelemetry["enabled"] !== safeConfig.enabled ||
    rawTelemetry["target"] !== safeConfig.target ||
    rawTelemetry["otlpEndpoint"] !== safeConfig.otlpEndpoint ||
    rawTelemetry["logPrompts"] !== safeConfig.logPrompts ||
    rawTelemetry["outfile"] !== safeConfig.outfile;

  if (!changed) {
    return {
      action: "enable",
      dry_run: dryRun,
      path: settingsPath,
      exists: loaded.exists,
      enabled: true,
      safe: true,
      log_prompts_safe: true,
      outfile: safeConfig.outfile,
      status: "unchanged",
      message: `Privacy-safe local telemetry is already configured in ${settingsPath}.`,
      telemetry: nextTelemetry,
      ok: true,
    };
  }

  root["telemetry"] = nextTelemetry;
  if (!dryRun) {
    await writeSettingsJson(settingsPath, root);
  }

  return {
    action: "enable",
    dry_run: dryRun,
    path: settingsPath,
    exists: loaded.exists,
    enabled: true,
    safe: true,
    log_prompts_safe: true,
    outfile: safeConfig.outfile,
    status: "updated",
    message: `Updated telemetry config in ${settingsPath} with privacy-safe defaults (logPrompts=false).`,
    telemetry: nextTelemetry,
    ok: true,
  };
}

/**
 * Disables telemetry by removing the top-level `telemetry` field from settings.json
 * while preserving all other top-level fields (mcpServers, hooks, theme, etc.).
 * Removing the managed `telemetry` object ensures idempotent disable/re-enable cycles.
 */
export async function runTelemetryDisable(
  options?: TelemetryDisableOptions,
): Promise<TelemetryManageResult> {
  const dryRun = Boolean(options?.dryRun);
  const settingsPath = resolveTelemetrySettingsPath({
    settingsPath: options?.settingsPath,
    homeDir: options?.homeDir,
  });

  const loaded = await readSettingsJson(settingsPath);
  if ("error" in loaded) {
    return {
      action: "disable",
      dry_run: dryRun,
      path: settingsPath,
      exists: loaded.exists,
      enabled: false,
      safe: false,
      log_prompts_safe: false,
      outfile: null,
      status: "error",
      message: loaded.error,
      error: loaded.error,
      ok: false,
    };
  }

  if (!loaded.exists) {
    return {
      action: "disable",
      dry_run: dryRun,
      path: settingsPath,
      exists: false,
      enabled: false,
      safe: true,
      log_prompts_safe: true,
      outfile: null,
      status: "not_found",
      message: `Settings file not found (${settingsPath}); nothing to disable.`,
      telemetry: null,
      ok: true,
    };
  }

  const root = structuredClone(loaded.data);
  const rawTelemetry = root["telemetry"];
  if (rawTelemetry === undefined) {
    return {
      action: "disable",
      dry_run: dryRun,
      path: settingsPath,
      exists: true,
      enabled: false,
      safe: true,
      log_prompts_safe: true,
      outfile: null,
      status: "already_disabled",
      message: `Telemetry is already absent/disabled in ${settingsPath}; no changes made.`,
      telemetry: null,
      ok: true,
    };
  }

  if (!isPlainObject(rawTelemetry)) {
    const errMsg = "`telemetry` field must be a JSON object.";
    return {
      action: "disable",
      dry_run: dryRun,
      path: settingsPath,
      exists: true,
      enabled: false,
      safe: false,
      log_prompts_safe: false,
      outfile: null,
      status: "error",
      message: errMsg,
      error: errMsg,
      ok: false,
    };
  }

  delete root["telemetry"];
  if (!dryRun) {
    await writeSettingsJson(settingsPath, root);
  }

  return {
    action: "disable",
    dry_run: dryRun,
    path: settingsPath,
    exists: true,
    enabled: false,
    safe: true,
    log_prompts_safe: true,
    outfile: null,
    status: "disabled",
    message: `Removed top-level \`telemetry\` field from ${settingsPath}; all other settings preserved.`,
    telemetry: null,
    ok: true,
  };
}

export async function runTelemetryStatus(
  options?: TelemetryStatusOptions,
): Promise<TelemetryManageResult> {
  const settingsPath = resolveTelemetrySettingsPath({
    settingsPath: options?.settingsPath,
    homeDir: options?.homeDir,
  });

  const loaded = await readSettingsJson(settingsPath);
  if ("error" in loaded) {
    return {
      action: "status",
      dry_run: false,
      path: settingsPath,
      exists: loaded.exists,
      enabled: false,
      safe: false,
      log_prompts_safe: false,
      outfile: null,
      status: "error",
      message: loaded.error,
      error: loaded.error,
      ok: false,
    };
  }

  if (!loaded.exists) {
    return {
      action: "status",
      dry_run: false,
      path: settingsPath,
      exists: false,
      enabled: false,
      safe: false,
      log_prompts_safe: true,
      outfile: null,
      status: "not_found",
      message: `Settings file not found (${settingsPath}).`,
      telemetry: null,
      ok: true,
    };
  }

  const rawTelemetry = loaded.data["telemetry"];
  if (rawTelemetry === undefined) {
    return {
      action: "status",
      dry_run: false,
      path: settingsPath,
      exists: true,
      enabled: false,
      safe: true,
      log_prompts_safe: true,
      outfile: null,
      status: "inactive",
      message: `Telemetry is not configured in ${settingsPath}.`,
      telemetry: null,
      ok: true,
    };
  }

  if (!isPlainObject(rawTelemetry)) {
    const errMsg = "`telemetry` field must be a JSON object.";
    return {
      action: "status",
      dry_run: false,
      path: settingsPath,
      exists: true,
      enabled: false,
      safe: false,
      log_prompts_safe: false,
      outfile: null,
      status: "error",
      message: errMsg,
      error: errMsg,
      ok: false,
    };
  }

  const enabled = rawTelemetry["enabled"] === true;
  const logPromptsSafe = rawTelemetry["logPrompts"] === false;
  const targetLocal = rawTelemetry["target"] === "local";
  const otlpEmpty =
    rawTelemetry["otlpEndpoint"] === "" || rawTelemetry["otlpEndpoint"] === undefined;
  const safe = logPromptsSafe && targetLocal && otlpEmpty;
  const outfile =
    typeof rawTelemetry["outfile"] === "string" && rawTelemetry["outfile"].trim().length > 0
      ? rawTelemetry["outfile"].trim()
      : null;

  return {
    action: "status",
    dry_run: false,
    path: settingsPath,
    exists: true,
    enabled,
    safe,
    log_prompts_safe: logPromptsSafe,
    outfile,
    status: enabled ? "active" : "inactive",
    message: enabled
      ? `Telemetry is active in ${settingsPath} (logPrompts=${String(rawTelemetry["logPrompts"])}, outfile=${outfile ?? "unset"}).`
      : `Telemetry is inactive in ${settingsPath}.`,
    telemetry: rawTelemetry,
    ok: true,
  };
}

export function formatTelemetryManageResult(result: TelemetryManageResult): string {
  const dryPrefix = result.dry_run ? "[dry-run] " : "";
  const lines = [`${dryPrefix}agycraft-mcp telemetry ${result.action}`];
  if (result.status === "error") {
    lines.push(`  ERROR (${result.path}): ${result.error ?? result.message}`);
    return lines.join("\n");
  }
  lines.push(`  status: ${result.status} (${result.path})`);
  if (result.action === "status" && result.exists) {
    lines.push(
      `  enabled: ${result.enabled} | logPrompts===false: ${result.log_prompts_safe} | safe: ${result.safe} | outfile: ${result.outfile ?? "unset"}`,
    );
  } else if (result.message) {
    lines.push(`  ${result.message}`);
  }
  return lines.join("\n");
}
