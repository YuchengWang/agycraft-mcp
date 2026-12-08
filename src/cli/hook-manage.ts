import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type HookTarget = "agy" | "gemini" | "both";
export type HookKind = "stop" | "record";
export type HookAction = "enable" | "disable" | "status";

export interface HookTargetConfig {
  target: "agy" | "gemini" | "custom";
  path: string;
}

export interface HookEnableOptions {
  kind?: HookKind;
  target?: HookTarget;
  settingsPath?: string;
  command?: string;
  local?: boolean;
  lang?: string;
  dryRun?: boolean;
  homeDir?: string;
  argv1?: string;
}

export interface HookDisableOptions {
  kind?: HookKind;
  target?: HookTarget;
  settingsPath?: string;
  dryRun?: boolean;
  homeDir?: string;
}

export interface HookStatusOptions {
  kind?: HookKind;
  target?: HookTarget;
  settingsPath?: string;
  homeDir?: string;
}

export interface HookTargetResult {
  target: "agy" | "gemini" | "custom";
  path: string;
  exists: boolean;
  enabled: boolean;
  status:
    | "enabled"
    | "updated"
    | "unchanged"
    | "disabled"
    | "already_disabled"
    | "not_found"
    | "active"
    | "inactive"
    | "error";
  commands: string[];
  error?: string;
}

export interface HookManageResult {
  action: HookAction;
  kind: HookKind;
  dry_run: boolean;
  command?: string;
  targets: HookTargetResult[];
  ok: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAgycraftSubcommand(
  command: unknown,
  subcommand: "hook-check" | "record",
): command is string {
  if (typeof command !== "string") {
    return false;
  }
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }
  const hasSubcommand = new RegExp(`(?:^|\\s)${subcommand}(?:\\s|$)`).test(trimmed);
  if (!hasSubcommand) {
    return false;
  }
  return (
    /(?:^|\s|["'\\/])agycraft-mcp(?:\s|["']|$)/.test(trimmed) ||
    /(?:^|\s|["'\\/])dist[\\/]index\.js(?:\s|["']|$)/.test(trimmed)
  );
}

/**
 * Matches `agycraft-mcp hook-check` or `node .../dist/index.js hook-check` commands.
 */
export function isAgycraftHookCheckCommand(command: unknown): command is string {
  return isAgycraftSubcommand(command, "hook-check");
}

/**
 * Matches `agycraft-mcp record` or `node .../dist/index.js record` commands.
 */
export function isAgycraftHookRecordCommand(command: unknown): command is string {
  return isAgycraftSubcommand(command, "record");
}

export function resolveTargetSettingsPaths(options?: {
  kind?: HookKind;
  target?: HookTarget;
  settingsPath?: string;
  homeDir?: string;
}): HookTargetConfig[] {
  if (options?.settingsPath) {
    return [{ target: "custom", path: resolve(options.settingsPath) }];
  }
  const home = options?.homeDir ?? homedir();
  if (options?.kind === "record") {
    return [{ target: "agy", path: join(home, ".gemini", "config", "hooks.json") }];
  }
  const target = options?.target ?? "agy";
  const agyPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  const geminiPath = join(home, ".gemini", "settings.json");

  if (target === "agy") {
    return [{ target: "agy", path: agyPath }];
  }
  if (target === "gemini") {
    return [{ target: "gemini", path: geminiPath }];
  }
  return [
    { target: "agy", path: agyPath },
    { target: "gemini", path: geminiPath },
  ];
}

function quoteIfNeeded(filePath: string): string {
  return /\s/.test(filePath) ? `"${filePath}"` : filePath;
}

export function findLocalDistIndexPath(argv1?: string): string | null {
  if (argv1) {
    const resolvedArgv = resolve(argv1);
    if (
      /[\\/]dist[\\/]index\.js$/.test(resolvedArgv) &&
      !resolvedArgv.includes("node_modules") &&
      !resolvedArgv.includes("_npx") &&
      existsSync(resolvedArgv)
    ) {
      return resolvedArgv;
    }
  }

  try {
    const currentFile = fileURLToPath(import.meta.url);
    const candidates = [
      resolve(dirname(currentFile), "index.js"),
      resolve(dirname(currentFile), "../dist/index.js"),
      resolve(dirname(currentFile), "../../dist/index.js"),
    ];
    for (const candidate of candidates) {
      if (
        /[\\/]dist[\\/]index\.js$/.test(candidate) &&
        !candidate.includes("node_modules") &&
        existsSync(candidate)
      ) {
        return candidate;
      }
    }
  } catch {
    // Ignore URL resolution errors
  }

  return null;
}

export function findLocalBinInPath(binName = "agycraft-mcp"): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":").filter(Boolean)) {
    const candidate = join(dir, binName);
    if (!candidate.includes("_npx") && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveLocalRunnerPrefix(argv1?: string): string | null {
  const localDist = findLocalDistIndexPath(argv1);
  if (localDist) {
    return `${quoteIfNeeded(process.execPath)} ${quoteIfNeeded(localDist)}`;
  }
  const localBin = findLocalBinInPath("agycraft-mcp");
  if (localBin) {
    return quoteIfNeeded(localBin);
  }
  return null;
}

export function resolveHookCommand(options?: {
  kind?: HookKind;
  command?: string;
  local?: boolean;
  lang?: string;
  argv1?: string;
}): string {
  if (options?.command !== undefined) {
    const trimmed = options.command.trim();
    if (!trimmed) {
      throw new Error("--command cannot be empty.");
    }
    return trimmed;
  }

  const kind: HookKind = options?.kind ?? "stop";
  const subcommand = kind === "record" ? "record" : "hook-check";
  const langSuffix = kind === "stop" && options?.lang ? ` --lang ${options.lang}` : "";
  const argv1 = options?.argv1 ?? process.argv[1];

  if (options?.local) {
    const localDist = findLocalDistIndexPath(argv1);
    if (!localDist) {
      throw new Error(
        "Could not locate local dist/index.js. Run `npm run build` first or pass --command <cmd>.",
      );
    }
    return `node ${quoteIfNeeded(localDist)} ${subcommand}${langSuffix}`;
  }

  if (argv1) {
    const resolvedArgv = resolve(argv1);
    if (
      /[\\/]dist[\\/]index\.js$/.test(resolvedArgv) &&
      !resolvedArgv.includes("node_modules") &&
      !resolvedArgv.includes("_npx") &&
      existsSync(resolvedArgv)
    ) {
      return `node ${quoteIfNeeded(resolvedArgv)} ${subcommand}${langSuffix}`;
    }
    if (
      /[\\/]agycraft-mcp$/.test(resolvedArgv) &&
      !resolvedArgv.includes("_npx")
    ) {
      return `agycraft-mcp ${subcommand}${langSuffix}`;
    }
  }

  if (options?.argv1 === undefined) {
    const localRunner = resolveLocalRunnerPrefix(argv1);
    if (localRunner) {
      return `${localRunner} ${subcommand}${langSuffix}`;
    }
  }

  return `npx -y agycraft-mcp ${subcommand}${langSuffix}`;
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

function collectMatchingHookCommands(
  entries: unknown[],
  matcher: (command: unknown) => command is string,
): string[] {
  const found: string[] = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const innerHooks = entry["hooks"];
    if (!Array.isArray(innerHooks)) {
      continue;
    }
    for (const h of innerHooks) {
      if (isPlainObject(h) && matcher(h["command"])) {
        found.push(h["command"]);
      }
    }
  }
  return found;
}

async function writeSettingsJson(
  filePath: string,
  data: Record<string, unknown>,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export async function runHookEnable(
  options?: HookEnableOptions,
): Promise<HookManageResult> {
  const kind: HookKind = options?.kind ?? "stop";
  const hookEventKey = kind === "record" ? "PostInvocation" : "Stop";
  const isMatchingCommand =
    kind === "record" ? isAgycraftHookRecordCommand : isAgycraftHookCheckCommand;

  const command = resolveHookCommand({
    kind,
    command: options?.command,
    local: options?.local,
    lang: options?.lang,
    argv1: options?.argv1,
  });
  const dryRun = Boolean(options?.dryRun);
  const targets = resolveTargetSettingsPaths({
    kind,
    target: options?.target,
    settingsPath: options?.settingsPath,
    homeDir: options?.homeDir,
  });

  const results: HookTargetResult[] = [];
  let ok = true;

  for (const t of targets) {
    const loaded = await readSettingsJson(t.path);
    if ("error" in loaded) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: loaded.exists,
        enabled: false,
        status: "error",
        commands: [],
        error: loaded.error,
      });
      continue;
    }

    const root = structuredClone(loaded.data);
    const rawHooks = root["hooks"];
    if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: loaded.exists,
        enabled: false,
        status: "error",
        commands: [],
        error: "`hooks` field must be a JSON object.",
      });
      continue;
    }

    const hooksObj: Record<string, unknown> = isPlainObject(rawHooks)
      ? rawHooks
      : {};
    const rawEventHooks = hooksObj[hookEventKey];
    if (rawEventHooks !== undefined && !Array.isArray(rawEventHooks)) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: loaded.exists,
        enabled: false,
        status: "error",
        commands: [],
        error: `\`hooks.${hookEventKey}\` field must be a JSON array.`,
      });
      continue;
    }

    const eventArr: unknown[] = Array.isArray(rawEventHooks) ? rawEventHooks : [];
    const existingCommands = collectMatchingHookCommands(eventArr, isMatchingCommand);

    if (existingCommands.length > 0) {
      let changed = false;
      for (const entry of eventArr) {
        if (!isPlainObject(entry) || !Array.isArray(entry["hooks"])) {
          continue;
        }
        for (const h of entry["hooks"]) {
          if (isPlainObject(h) && isMatchingCommand(h["command"])) {
            if (h["command"] !== command) {
              h["command"] = command;
              changed = true;
            }
            if (kind === "record" && h["timeout"] !== 3000) {
              h["timeout"] = 3000;
              changed = true;
            }
          }
        }
      }

      if (changed && !dryRun) {
        await writeSettingsJson(t.path, root);
      }

      results.push({
        target: t.target,
        path: t.path,
        exists: loaded.exists,
        enabled: true,
        status: changed ? "updated" : "unchanged",
        commands: changed ? [command] : existingCommands,
      });
      continue;
    }

    if (kind === "record") {
      eventArr.push({
        matcher: ".*",
        hooks: [
          {
            type: "command",
            command,
            timeout: 3000,
          },
        ],
      });
    } else {
      eventArr.push({
        hooks: [
          {
            type: "command",
            command,
          },
        ],
      });
    }
    hooksObj[hookEventKey] = eventArr;
    root["hooks"] = hooksObj;

    if (!dryRun) {
      await writeSettingsJson(t.path, root);
    }

    results.push({
      target: t.target,
      path: t.path,
      exists: loaded.exists,
      enabled: true,
      status: "enabled",
      commands: [command],
    });
  }

  return {
    action: "enable",
    kind,
    dry_run: dryRun,
    command,
    targets: results,
    ok,
  };
}

export async function runHookDisable(
  options?: HookDisableOptions,
): Promise<HookManageResult> {
  const kind: HookKind = options?.kind ?? "stop";
  const hookEventKey = kind === "record" ? "PostInvocation" : "Stop";
  const isMatchingCommand =
    kind === "record" ? isAgycraftHookRecordCommand : isAgycraftHookCheckCommand;

  const dryRun = Boolean(options?.dryRun);
  const targets = resolveTargetSettingsPaths({
    kind,
    target: options?.target,
    settingsPath: options?.settingsPath,
    homeDir: options?.homeDir,
  });

  const results: HookTargetResult[] = [];
  let ok = true;

  for (const t of targets) {
    const loaded = await readSettingsJson(t.path);
    if ("error" in loaded) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: loaded.exists,
        enabled: false,
        status: "error",
        commands: [],
        error: loaded.error,
      });
      continue;
    }

    if (!loaded.exists) {
      results.push({
        target: t.target,
        path: t.path,
        exists: false,
        enabled: false,
        status: "not_found",
        commands: [],
      });
      continue;
    }

    const root = structuredClone(loaded.data);
    const rawHooks = root["hooks"];
    if (rawHooks === undefined) {
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "already_disabled",
        commands: [],
      });
      continue;
    }
    if (!isPlainObject(rawHooks)) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "error",
        commands: [],
        error: "`hooks` field must be a JSON object.",
      });
      continue;
    }

    const rawEventHooks = rawHooks[hookEventKey];
    if (rawEventHooks === undefined) {
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "already_disabled",
        commands: [],
      });
      continue;
    }
    if (!Array.isArray(rawEventHooks)) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "error",
        commands: [],
        error: `\`hooks.${hookEventKey}\` field must be a JSON array.`,
      });
      continue;
    }

    const removedCommands: string[] = [];
    const nextEventHooks: unknown[] = [];

    for (const entry of rawEventHooks) {
      if (!isPlainObject(entry) || !Array.isArray(entry["hooks"])) {
        nextEventHooks.push(entry);
        continue;
      }

      const keptHooks: unknown[] = [];
      let entryHadMatch = false;
      for (const h of entry["hooks"]) {
        if (isPlainObject(h) && isMatchingCommand(h["command"])) {
          removedCommands.push(h["command"]);
          entryHadMatch = true;
        } else {
          keptHooks.push(h);
        }
      }

      if (!entryHadMatch) {
        nextEventHooks.push(entry);
      } else if (keptHooks.length > 0) {
        nextEventHooks.push({
          ...entry,
          hooks: keptHooks,
        });
      }
      // If entryHadMatch && keptHooks.length === 0, drop the empty wrapper group
    }

    if (removedCommands.length === 0) {
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "already_disabled",
        commands: [],
      });
      continue;
    }

    if (nextEventHooks.length > 0) {
      rawHooks[hookEventKey] = nextEventHooks;
    } else {
      delete rawHooks[hookEventKey];
    }

    if (Object.keys(rawHooks).length === 0) {
      delete root["hooks"];
    }

    if (!dryRun) {
      await writeSettingsJson(t.path, root);
    }

    results.push({
      target: t.target,
      path: t.path,
      exists: true,
      enabled: false,
      status: "disabled",
      commands: removedCommands,
    });
  }

  return {
    action: "disable",
    kind,
    dry_run: dryRun,
    targets: results,
    ok,
  };
}

export async function runHookStatus(
  options?: HookStatusOptions,
): Promise<HookManageResult> {
  const kind: HookKind = options?.kind ?? "stop";
  const hookEventKey = kind === "record" ? "PostInvocation" : "Stop";
  const isMatchingCommand =
    kind === "record" ? isAgycraftHookRecordCommand : isAgycraftHookCheckCommand;

  const targets = resolveTargetSettingsPaths({
    kind,
    target: options?.target,
    settingsPath: options?.settingsPath,
    homeDir: options?.homeDir,
  });

  const results: HookTargetResult[] = [];
  let ok = true;

  for (const t of targets) {
    const loaded = await readSettingsJson(t.path);
    if ("error" in loaded) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: loaded.exists,
        enabled: false,
        status: "error",
        commands: [],
        error: loaded.error,
      });
      continue;
    }

    if (!loaded.exists) {
      results.push({
        target: t.target,
        path: t.path,
        exists: false,
        enabled: false,
        status: "not_found",
        commands: [],
      });
      continue;
    }

    const rawHooks = loaded.data["hooks"];
    if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "error",
        commands: [],
        error: "`hooks` field must be a JSON object.",
      });
      continue;
    }

    const rawEventHooks = isPlainObject(rawHooks) ? rawHooks[hookEventKey] : undefined;
    if (rawEventHooks !== undefined && !Array.isArray(rawEventHooks)) {
      ok = false;
      results.push({
        target: t.target,
        path: t.path,
        exists: true,
        enabled: false,
        status: "error",
        commands: [],
        error: `\`hooks.${hookEventKey}\` field must be a JSON array.`,
      });
      continue;
    }

    const commands = Array.isArray(rawEventHooks)
      ? collectMatchingHookCommands(rawEventHooks, isMatchingCommand)
      : [];
    const enabled = commands.length > 0;

    results.push({
      target: t.target,
      path: t.path,
      exists: true,
      enabled,
      status: enabled ? "active" : "inactive",
      commands,
    });
  }

  return {
    action: "status",
    kind,
    dry_run: false,
    targets: results,
    ok,
  };
}

export function formatHookManageResult(result: HookManageResult): string {
  const lines: string[] = [];
  const dryPrefix = result.dry_run ? "[dry-run] " : "";
  const kindSuffix = result.kind === "record" ? " (kind: record)" : "";
  lines.push(`${dryPrefix}agycraft-mcp hook ${result.action}${kindSuffix}`);
  for (const t of result.targets) {
    if (t.status === "error") {
      lines.push(`  [${t.target}] ERROR (${t.path}): ${t.error}`);
      continue;
    }
    const cmdInfo = t.commands.length > 0 ? ` -> ${t.commands.join(", ")}` : "";
    lines.push(`  [${t.target}] ${t.status} (${t.path})${cmdInfo}`);
  }
  return lines.join("\n");
}
