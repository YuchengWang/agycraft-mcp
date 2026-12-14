import { access, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { SupportedLocale } from "../i18n.js";
import { estimateTokens } from "./rules-hygiene.js";

export type McpScope = "global" | "global_plugin" | "project" | "project_plugin";
export type McpPlatform = "agy" | "claude-code" | "codex" | "cursor";
export type McpLoadingMode = "eager" | "lazy" | "unknown";
export type McpAuditSeverity = "ok" | "warn" | "error" | "info";

export const MCP_HEAVY_SCHEMA_WARN_TOKENS = 10_000;
export const MCP_HEAVY_SCHEMA_ERROR_TOKENS = 25_000;
export const MCP_MANY_TOOLS_WARN_COUNT = 20;

export interface McpHeavyTool {
  name: string;
  bytes: number;
  tokens: number;
}

export interface AuditedMcpServer {
  name: string;
  scope: McpScope;
  platform: McpPlatform;
  dimension: "global" | "project";
  plugin_name?: string;
  source_label: string;
  enabled: boolean;
  loading_mode: McpLoadingMode;
  consumption_mechanism: string;
  has_cache: boolean;
  cache_dir_name?: string;
  tool_count: number;
  schema_bytes: number;
  lazy_manifest_tokens_per_turn: number;
  full_schema_tokens: number;
  instructions_bytes: number;
  instructions_tokens: number;
  on_demand_load_tokens: number;
  effective_per_turn_tokens: number;
  top_heavy_tools: McpHeavyTool[];
  dead_entrypoint?: boolean;
  dead_entrypoint_target?: string;
  observed_calls_7d?: number;
  zombie_candidate?: boolean;
}

export interface McpDimensionSummary {
  configured_count: number;
  enabled_count: number;
  tool_count: number;
  per_turn_tokens: number;
  full_schema_tokens: number;
  servers: AuditedMcpServer[];
}

export interface StaleMcpCache {
  name: string;
  tool_count: number;
  schema_bytes: number;
  full_schema_tokens: number;
}

export interface McpAuditCheck {
  id:
    | "mcp_heavy_schema"
    | "mcp_many_tools"
    | "mcp_shadow_duplicate"
    | "mcp_functional_overlap"
    | "mcp_stale_cache"
    | "mcp_dead_entrypoint"
    | "mcp_zombie_server";
  severity: McpAuditSeverity;
  title: string;
  detail: string;
  fix_hint?: string;
}

export interface McpAuditReport {
  locale: SupportedLocale;
  thresholds: {
    heavy_schema_warn_tokens: number;
    heavy_schema_error_tokens: number;
    many_tools_warn_count: number;
  };
  global: McpDimensionSummary;
  project: McpDimensionSummary;
  stale_caches: StaleMcpCache[];
  combined: {
    configured_servers: number;
    active_servers: number;
    total_tools: number;
    per_turn_manifest_tokens: number;
    full_schema_tokens: number;
    estimated_lazy_savings_tokens: number;
    estimated_lazy_savings_pct: number;
  };
  shadow_duplicates: string[];
  functional_overlaps: string[][];
  checks: McpAuditCheck[];
  recommendations: string[];
}

export interface McpAuditOptions {
  cwd?: string;
  homeDir?: string;
  geminiDir?: string;
  claudeJsonPath?: string;
  codexConfigPath?: string;
  cursorMcpPath?: string;
  locale?: SupportedLocale;
  topN?: number;
  observedToolUsage?: Record<string, number>;
}

interface DiscoveredMcpServer {
  name: string;
  scope: McpScope;
  platform: McpPlatform;
  dimension: "global" | "project";
  plugin_name?: string;
  source_label: string;
  enabled: boolean;
  explicitMode?: McpLoadingMode;
  command?: string;
  args?: string[];
}

interface CachedMcpSchema {
  dirName: string;
  toolNames: string[];
  toolCount: number;
  schemaBytes: number;
  fullSchemaTokens: number;
  instructionsBytes: number;
  instructionsTokens: number;
  topHeavyTools: McpHeavyTool[];
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

async function listSubdirs(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function parseLoadingModeHint(entry: Record<string, unknown>): McpLoadingMode | undefined {
  if (entry.eager === true || entry.lazy === false || entry.loading_mode === "eager") {
    return "eager";
  }
  if (
    entry.lazy === true ||
    entry.eager === false ||
    entry.loading_mode === "lazy" ||
    entry.defer_loading === true
  ) {
    return "lazy";
  }
  return undefined;
}

function parseEntryEnabled(entry: Record<string, unknown>): boolean {
  if (entry.disabled === true || entry.enabled === false) {
    return false;
  }
  return true;
}

async function loadEnablementOverrides(geminiDir: string): Promise<Map<string, boolean>> {
  const overrides = new Map<string, boolean>();
  const parsed = await readJsonSafe(join(geminiDir, "mcp-server-enablement.json"));
  if (!parsed) {
    return overrides;
  }
  for (const [name, val] of Object.entries(parsed)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const enabledVal = (val as Record<string, unknown>).enabled;
      if (typeof enabledVal === "boolean") {
        overrides.set(name, enabledVal);
      }
    }
  }
  return overrides;
}

async function extractServersFromConfig(
  filePath: string,
  scope: McpScope,
  platform: McpPlatform,
  dimension: "global" | "project",
  sourceLabel: string,
  enablementOverrides: Map<string, boolean>,
  pluginName?: string,
  claudeProjectOverrides?: {
    disabledSet: Set<string>;
    enabledSet: Set<string>;
  },
): Promise<DiscoveredMcpServer[]> {
  const root = await readJsonSafe(filePath);
  if (!root) {
    return [];
  }
  const mcpServers = root.mcpServers;
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return [];
  }

  return extractServersFromMcpObject(
    mcpServers as Record<string, unknown>,
    scope,
    platform,
    dimension,
    sourceLabel,
    enablementOverrides,
    pluginName,
    claudeProjectOverrides,
  );
}

function extractServersFromMcpObject(
  mcpServers: Record<string, unknown>,
  scope: McpScope,
  platform: McpPlatform,
  dimension: "global" | "project",
  sourceLabel: string,
  enablementOverrides: Map<string, boolean>,
  pluginName?: string,
  claudeProjectOverrides?: {
    disabledSet: Set<string>;
    enabledSet: Set<string>;
  },
): DiscoveredMcpServer[] {
  const out: DiscoveredMcpServer[] = [];
  for (const [name, rawEntry] of Object.entries(mcpServers)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const entryEnabled = parseEntryEnabled(entry);
    const override = enablementOverrides.get(name);
    let enabled = override !== undefined ? override : entryEnabled;
    if (claudeProjectOverrides) {
      if (claudeProjectOverrides.disabledSet.has(name)) {
        enabled = false;
      } else if (claudeProjectOverrides.enabledSet.has(name)) {
        enabled = entryEnabled;
      }
    }
    const explicitMode = parseLoadingModeHint(entry);
    const command = typeof entry.command === "string" ? entry.command.trim() : undefined;
    const args = Array.isArray(entry.args)
      ? entry.args.filter((a): a is string => typeof a === "string")
      : undefined;

    out.push({
      name,
      scope,
      platform,
      dimension,
      ...(pluginName ? { plugin_name: pluginName } : {}),
      source_label: sourceLabel,
      enabled,
      ...(explicitMode ? { explicitMode } : {}),
      ...(command ? { command } : {}),
      ...(args && args.length > 0 ? { args } : {}),
    });
  }
  return out;
}

function parseCodexTomlMcpServers(raw: string): Array<{ name: string; enabled: boolean }> {
  const servers = new Map<string, boolean>();
  let currentServer: string | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const headerMatch = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (headerMatch) {
      const section = (headerMatch[1] ?? "").trim();
      if (section.startsWith("mcp_servers.")) {
        const rest = section.slice("mcp_servers.".length).trim();
        let parsedName: string | null = null;
        if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2 && !rest.slice(1, -1).includes('"')) {
          parsedName = rest.slice(1, -1);
        } else if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2 && !rest.slice(1, -1).includes("'")) {
          parsedName = rest.slice(1, -1);
        } else if (rest.length > 0 && !rest.includes(".")) {
          parsedName = rest;
        }
        currentServer = parsedName;
        if (currentServer && !servers.has(currentServer)) {
          servers.set(currentServer, true);
        }
      } else {
        currentServer = null;
      }
      continue;
    }

    if (!currentServer) {
      continue;
    }

    // Only extract enabled / disabled booleans; never read command, args, env, or secrets
    const boolMatch = /^(enabled|disabled)\s*=\s*(true|false)\b/.exec(line);
    if (boolMatch) {
      const key = boolMatch[1];
      const val = boolMatch[2] === "true";
      if (key === "disabled" && val) {
        servers.set(currentServer, false);
      } else if (key === "enabled" && !val) {
        servers.set(currentServer, false);
      }
    }
  }

  return Array.from(servers.entries()).map(([name, enabled]) => ({ name, enabled }));
}

async function extractCodexMcpServers(filePath: string): Promise<DiscoveredMcpServer[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return [];
  }
  return parseCodexTomlMcpServers(raw).map((srv) => ({
    name: srv.name,
    scope: "global" as const,
    platform: "codex" as const,
    dimension: "global" as const,
    source_label: "~/.codex/config.toml",
    enabled: srv.enabled,
  }));
}

async function loadClaudeJsonMcpServers(
  claudeJsonPath: string,
  cwd: string,
  enablementOverrides: Map<string, boolean>,
): Promise<{
  globalServers: DiscoveredMcpServer[];
  projectServers: DiscoveredMcpServer[];
  disabledMcpjsonSet: Set<string>;
  enabledMcpjsonSet: Set<string>;
}> {
  const disabledMcpjsonSet = new Set<string>();
  const enabledMcpjsonSet = new Set<string>();
  const root = await readJsonSafe(claudeJsonPath);
  if (!root) {
    return { globalServers: [], projectServers: [], disabledMcpjsonSet, enabledMcpjsonSet };
  }

  const globalServers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? extractServersFromMcpObject(
          root.mcpServers as Record<string, unknown>,
          "global",
          "claude-code",
          "global",
          "~/.claude.json",
          enablementOverrides,
        )
      : [];

  const projectServers: DiscoveredMcpServer[] = [];
  const projects = root.projects;
  if (projects && typeof projects === "object" && !Array.isArray(projects)) {
    const projectsObj = projects as Record<string, unknown>;
    const candidateKeys = new Set<string>([resolve(cwd), cwd]);
    try {
      candidateKeys.add(await realpath(cwd));
    } catch {
      // ignore unresolvable cwd
    }

    let projectEntry: Record<string, unknown> | null = null;
    for (const key of candidateKeys) {
      const val = projectsObj[key];
      if (val && typeof val === "object" && !Array.isArray(val)) {
        projectEntry = val as Record<string, unknown>;
        break;
      }
    }

    if (projectEntry) {
      if (Array.isArray(projectEntry.disabledMcpjsonServers)) {
        for (const item of projectEntry.disabledMcpjsonServers) {
          if (typeof item === "string") {
            disabledMcpjsonSet.add(item);
          }
        }
      }
      if (Array.isArray(projectEntry.enabledMcpjsonServers)) {
        for (const item of projectEntry.enabledMcpjsonServers) {
          if (typeof item === "string") {
            enabledMcpjsonSet.add(item);
          }
        }
      }
      if (
        projectEntry.mcpServers &&
        typeof projectEntry.mcpServers === "object" &&
        !Array.isArray(projectEntry.mcpServers)
      ) {
        projectServers.push(
          ...extractServersFromMcpObject(
            projectEntry.mcpServers as Record<string, unknown>,
            "project",
            "claude-code",
            "project",
            "~/.claude.json#project",
            enablementOverrides,
            undefined,
            { disabledSet: disabledMcpjsonSet, enabledSet: enabledMcpjsonSet },
          ),
        );
      }
    }
  }

  return { globalServers, projectServers, disabledMcpjsonSet, enabledMcpjsonSet };
}

async function scanCachedSchemas(geminiDir: string): Promise<Map<string, CachedMcpSchema>> {
  const caches = new Map<string, CachedMcpSchema>();
  const mcpRoots = [
    join(geminiDir, "antigravity-cli", "mcp"),
    join(geminiDir, "antigravity", "mcp"),
  ];

  for (const root of mcpRoots) {
    const subdirs = await listSubdirs(root);
    for (const dirName of subdirs) {
      if (caches.has(dirName)) {
        continue;
      }
      const fullDir = join(root, dirName);
      let entries;
      try {
        entries = await readdir(fullDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const tools: McpHeavyTool[] = [];
      const toolNames: string[] = [];
      let schemaBytes = 0;
      let fullSchemaTokens = 0;
      let instructionsBytes = 0;
      let instructionsTokens = 0;

      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const entryPath = join(fullDir, entry.name);
        if (entry.name.endsWith(".json")) {
          try {
            const content = await readFile(entryPath, "utf8");
            const est = estimateTokens(content);
            const toolName = entry.name.slice(0, -5);
            toolNames.push(toolName);
            schemaBytes += est.bytes;
            fullSchemaTokens += est.tokens;
            tools.push({
              name: toolName,
              bytes: est.bytes,
              tokens: est.tokens,
            });
          } catch {
            // ignore unreadable tool schema
          }
        } else if (entry.name === "instructions.md") {
          try {
            const content = await readFile(entryPath, "utf8");
            const est = estimateTokens(content);
            instructionsBytes = est.bytes;
            instructionsTokens = est.tokens;
          } catch {
            // ignore unreadable instructions
          }
        }
      }

      toolNames.sort((a, b) => a.localeCompare(b));
      tools.sort((a, b) => b.tokens - a.tokens || b.bytes - a.bytes || a.name.localeCompare(b.name));

      caches.set(dirName, {
        dirName,
        toolNames,
        toolCount: tools.length,
        schemaBytes,
        fullSchemaTokens,
        instructionsBytes,
        instructionsTokens,
        topHeavyTools: tools.slice(0, 3),
      });
    }
  }

  return caches;
}

function matchCacheForServer(
  server: DiscoveredMcpServer,
  caches: Map<string, CachedMcpSchema>,
): CachedMcpSchema | undefined {
  const exact = caches.get(server.name);
  if (exact) {
    return exact;
  }
  if (server.plugin_name) {
    const underscoreKey = `${server.plugin_name}_${server.name}`;
    if (caches.has(underscoreKey)) {
      return caches.get(underscoreKey);
    }
    const dashKey = `${server.plugin_name}-${server.name}`;
    if (caches.has(dashKey)) {
      return caches.get(dashKey);
    }
  }
  const suffix = `_${server.name}`;
  for (const [dirName, cache] of caches.entries()) {
    if (dirName.endsWith(suffix)) {
      return cache;
    }
  }
  return undefined;
}

function isExplicitFilesystemPath(value: string): boolean {
  if (!value || value.startsWith("http://") || value.startsWith("https://")) {
    return false;
  }
  return (
    value.startsWith("/") ||
    value.startsWith("~/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

function resolveConfiguredPath(value: string, cwd: string, homeDir: string): string {
  if (value.startsWith("~/")) {
    return join(homeDir, value.slice(2));
  }
  if (isAbsolute(value)) {
    return value;
  }
  return resolve(cwd, value);
}

function redactPathForAudit(value: string, cwd: string, homeDir: string): string {
  const normalizedHome = homeDir.endsWith("/") ? homeDir.slice(0, -1) : homeDir;
  const normalizedCwd = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  if (normalizedCwd && (value === normalizedCwd || value.startsWith(`${normalizedCwd}/`))) {
    const rel = value.slice(normalizedCwd.length);
    return rel ? `.${rel}` : ".";
  }
  if (normalizedHome && (value === normalizedHome || value.startsWith(`${normalizedHome}/`))) {
    const rel = value.slice(normalizedHome.length);
    return rel ? `~${rel}` : "~";
  }
  return "<external-path>";
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const PACKAGE_RUNNER_COMMANDS = new Set(["npx", "uvx", "bunx", "pnpx", "docker", "podman"]);

async function checkDeadEntrypoint(
  server: DiscoveredMcpServer,
  cwd: string,
  homeDir: string,
): Promise<{ dead: boolean; target?: string }> {
  if (!server.command) {
    return { dead: false };
  }
  if (isExplicitFilesystemPath(server.command)) {
    const resolvedCmd = resolveConfiguredPath(server.command, cwd, homeDir);
    if (!(await pathExists(resolvedCmd))) {
      return { dead: true, target: redactPathForAudit(resolvedCmd, cwd, homeDir) };
    }
  }
  const cmdBase = basename(server.command).replace(/\.(exe|cmd|bat)$/i, "");
  if (!PACKAGE_RUNNER_COMMANDS.has(cmdBase) && server.args) {
    for (const arg of server.args) {
      if (arg.startsWith("-")) {
        continue;
      }
      if (isExplicitFilesystemPath(arg)) {
        const resolvedArg = resolveConfiguredPath(arg, cwd, homeDir);
        if (!(await pathExists(resolvedArg))) {
          return { dead: true, target: redactPathForAudit(resolvedArg, cwd, homeDir) };
        }
        break;
      }
    }
  }
  return { dead: false };
}

function dedupeActiveServersAcrossPlatforms(servers: AuditedMcpServer[]): AuditedMcpServer[] {
  const byKey = new Map<string, AuditedMcpServer>();
  for (const srv of servers) {
    const key = srv.cache_dir_name ?? srv.name;
    const existing = byKey.get(key);
    if (!existing || (existing.platform !== "agy" && srv.platform === "agy")) {
      byKey.set(key, srv);
    }
  }
  return Array.from(byKey.values());
}

function countObservedCallsForServer(
  serverName: string,
  cache: CachedMcpSchema | undefined,
  observedToolUsage?: Record<string, number>,
): number | undefined {
  if (!observedToolUsage || Object.keys(observedToolUsage).length === 0) {
    return undefined;
  }
  const normalizedServer = serverName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const exactToolSet = new Set(
    (cache?.toolNames ?? []).map((t) => t.toLowerCase()),
  );
  let total = 0;
  for (const [rawTool, count] of Object.entries(observedToolUsage)) {
    if (!Number.isFinite(count) || count <= 0) {
      continue;
    }
    const lowerTool = rawTool.toLowerCase();
    if (exactToolSet.has(lowerTool)) {
      total += count;
      continue;
    }
    if (lowerTool.startsWith("mcp_")) {
      const rest = lowerTool.slice(4);
      const normRest = rest.replace(/[^a-z0-9]/g, "");
      if (normalizedServer.length > 0 && normRest.startsWith(normalizedServer)) {
        total += count;
      }
    }
  }
  return total;
}

function buildAuditedServer(
  server: DiscoveredMcpServer,
  cache: CachedMcpSchema | undefined,
  entrypointCheck?: { dead: boolean; target?: string },
  observedToolUsage?: Record<string, number>,
): AuditedMcpServer {
  const hasCache = cache !== undefined;
  const toolCount = cache?.toolCount ?? 0;
  const schemaBytes = cache?.schemaBytes ?? 0;
  const fullSchemaTokens = cache?.fullSchemaTokens ?? 0;
  const instructionsBytes = cache?.instructionsBytes ?? 0;
  const instructionsTokens = cache?.instructionsTokens ?? 0;
  const onDemandLoadTokens = fullSchemaTokens + instructionsTokens;

  const manifestText =
    cache && cache.toolNames.length > 0
      ? `# ${server.name}\nLazy:\n${cache.toolNames.join("\n")}`
      : `# ${server.name}`;
  const lazyManifestTokensPerTurn = estimateTokens(manifestText).tokens;

  let loadingMode: McpLoadingMode = "unknown";
  if (server.explicitMode) {
    loadingMode = server.explicitMode;
  } else if (hasCache && toolCount >= 5) {
    loadingMode = "lazy";
  }

  let effectivePerTurnTokens = 0;
  if (server.enabled) {
    effectivePerTurnTokens =
      loadingMode === "eager" ? onDemandLoadTokens : lazyManifestTokensPerTurn;
  }

  let consumptionMechanism: string;
  if (hasCache) {
    consumptionMechanism =
      loadingMode === "eager"
        ? "eager_full_schema"
        : loadingMode === "lazy"
          ? "lazy_manifest"
          : "cached_schema";
  } else {
    consumptionMechanism =
      server.platform === "agy" ? "no_local_cache" : "remote_or_unprobed_schema";
  }

  const observedCalls = countObservedCallsForServer(
    server.name,
    cache,
    observedToolUsage,
  );
  const zombieCandidate =
    observedCalls === 0 &&
    server.enabled &&
    (fullSchemaTokens >= 3_000 || effectivePerTurnTokens >= 500);

  return {
    name: server.name,
    scope: server.scope,
    platform: server.platform,
    dimension: server.dimension,
    ...(server.plugin_name ? { plugin_name: server.plugin_name } : {}),
    source_label: server.source_label,
    enabled: server.enabled,
    loading_mode: loadingMode,
    consumption_mechanism: consumptionMechanism,
    has_cache: hasCache,
    ...(cache ? { cache_dir_name: cache.dirName } : {}),
    tool_count: toolCount,
    schema_bytes: schemaBytes,
    lazy_manifest_tokens_per_turn: lazyManifestTokensPerTurn,
    full_schema_tokens: fullSchemaTokens,
    instructions_bytes: instructionsBytes,
    instructions_tokens: instructionsTokens,
    on_demand_load_tokens: onDemandLoadTokens,
    effective_per_turn_tokens: effectivePerTurnTokens,
    top_heavy_tools: cache?.topHeavyTools ?? [],
    ...(observedCalls !== undefined ? { observed_calls_7d: observedCalls } : {}),
    ...(zombieCandidate ? { zombie_candidate: true } : {}),
    ...(entrypointCheck?.dead
      ? {
          dead_entrypoint: true,
          ...(entrypointCheck.target ? { dead_entrypoint_target: entrypointCheck.target } : {}),
        }
      : {}),
  };
}

function summarizeDimension(servers: AuditedMcpServer[]): McpDimensionSummary {
  const sorted = [...servers].sort(
    (a, b) =>
      b.full_schema_tokens - a.full_schema_tokens ||
      b.effective_per_turn_tokens - a.effective_per_turn_tokens ||
      a.name.localeCompare(b.name),
  );
  const active = sorted.filter((s) => s.enabled);
  return {
    configured_count: sorted.length,
    enabled_count: active.length,
    tool_count: active.reduce((sum, s) => sum + s.tool_count, 0),
    per_turn_tokens: active.reduce((sum, s) => sum + s.effective_per_turn_tokens, 0),
    full_schema_tokens: active.reduce((sum, s) => sum + s.on_demand_load_tokens, 0),
    servers: sorted,
  };
}

function detectFunctionalOverlaps(activeServers: AuditedMcpServer[]): string[][] {
  const activeNames = new Set(activeServers.map((s) => s.name.toLowerCase()));
  const groups: string[][] = [];

  const browserAutomation = ["cua", "chrome_devtools", "playwright", "puppeteer"].filter((n) =>
    activeNames.has(n),
  );
  if (browserAutomation.length >= 2) {
    groups.push(browserAutomation);
  }

  return groups;
}

export async function analyzeMcpAudit(
  options?: McpAuditOptions,
): Promise<McpAuditReport> {
  const cwd = options?.cwd ?? process.cwd();
  const homeDir = options?.homeDir ?? homedir();
  const geminiDir = options?.geminiDir ?? join(homeDir, ".gemini");
  const claudeJsonPath = options?.claudeJsonPath ?? join(homeDir, ".claude.json");
  const codexConfigPath = options?.codexConfigPath ?? join(homeDir, ".codex", "config.toml");
  const cursorMcpPath = options?.cursorMcpPath ?? join(homeDir, ".cursor", "mcp.json");
  const locale: SupportedLocale = options?.locale ?? "en";

  const enablementOverrides = await loadEnablementOverrides(geminiDir);
  const discoveredRaw: DiscoveredMcpServer[] = [];

  // 1. Global configs (AGY)
  const globalFiles: Array<{ path: string; label: string }> = [
    {
      path: join(geminiDir, "config", "mcp_config.json"),
      label: "~/.gemini/config/mcp_config.json",
    },
    {
      path: join(geminiDir, "antigravity", "mcp_config.json"),
      label: "~/.gemini/antigravity/mcp_config.json",
    },
    {
      path: join(geminiDir, "antigravity-ide", "mcp_config.json"),
      label: "~/.gemini/antigravity-ide/mcp_config.json",
    },
  ];
  for (const gf of globalFiles) {
    discoveredRaw.push(
      ...(await extractServersFromConfig(
        gf.path,
        "global",
        "agy",
        "global",
        gf.label,
        enablementOverrides,
      )),
    );
  }

  const globalPlugins = await listSubdirs(join(geminiDir, "config", "plugins"));
  for (const pluginName of globalPlugins) {
    discoveredRaw.push(
      ...(await extractServersFromConfig(
        join(geminiDir, "config", "plugins", pluginName, "mcp_config.json"),
        "global_plugin",
        "agy",
        "global",
        `~/.gemini/config/plugins/${pluginName}/mcp_config.json`,
        enablementOverrides,
        pluginName,
      )),
    );
  }

  // 1b. Global configs (Claude Code, Codex, Cursor)
  const claudeData = await loadClaudeJsonMcpServers(claudeJsonPath, cwd, enablementOverrides);
  discoveredRaw.push(...claudeData.globalServers);
  discoveredRaw.push(...(await extractCodexMcpServers(codexConfigPath)));
  discoveredRaw.push(
    ...(await extractServersFromConfig(
      cursorMcpPath,
      "global",
      "cursor",
      "global",
      "~/.cursor/mcp.json",
      enablementOverrides,
    )),
  );

  // 2. Project configs (AGY, Claude Code, Cursor)
  const claudeProjectOverrides =
    claudeData.disabledMcpjsonSet.size > 0 || claudeData.enabledMcpjsonSet.size > 0
      ? {
          disabledSet: claudeData.disabledMcpjsonSet,
          enabledSet: claudeData.enabledMcpjsonSet,
        }
      : undefined;
  discoveredRaw.push(
    ...(await extractServersFromConfig(
      join(cwd, ".mcp.json"),
      "project",
      "agy",
      "project",
      "./.mcp.json",
      enablementOverrides,
      undefined,
      claudeProjectOverrides,
    )),
  );
  discoveredRaw.push(...claudeData.projectServers);
  discoveredRaw.push(
    ...(await extractServersFromConfig(
      join(cwd, ".cursor", "mcp.json"),
      "project",
      "cursor",
      "project",
      "./.cursor/mcp.json",
      enablementOverrides,
    )),
  );

  const projectPlugins = await listSubdirs(join(cwd, ".agent", "plugins"));
  for (const pluginName of projectPlugins) {
    discoveredRaw.push(
      ...(await extractServersFromConfig(
        join(cwd, ".agent", "plugins", pluginName, "mcp_config.json"),
        "project_plugin",
        "agy",
        "project",
        `./.agent/plugins/${pluginName}/mcp_config.json`,
        enablementOverrides,
        pluginName,
      )),
    );
  }

  // Deduplicate within the same dimension & platform
  const seenInDimension = new Set<string>();
  const discovered: DiscoveredMcpServer[] = [];
  for (const srv of discoveredRaw) {
    const key = `${srv.dimension}:${srv.platform}:${srv.name}`;
    if (seenInDimension.has(key)) {
      continue;
    }
    seenInDimension.add(key);
    discovered.push(srv);
  }

  // 3. Cached schemas (zero subprocess spawning)
  const caches = await scanCachedSchemas(geminiDir);
  const matchedCacheDirs = new Set<string>();

  const globalServers: AuditedMcpServer[] = [];
  const projectServers: AuditedMcpServer[] = [];

  for (const srv of discovered) {
    const cache = matchCacheForServer(srv, caches);
    if (cache) {
      matchedCacheDirs.add(cache.dirName);
    }
    const entrypointCheck = await checkDeadEntrypoint(srv, cwd, homeDir);
    const audited = buildAuditedServer(
      srv,
      cache,
      entrypointCheck,
      options?.observedToolUsage,
    );
    if (srv.dimension === "global") {
      globalServers.push(audited);
    } else {
      projectServers.push(audited);
    }
  }

  const staleCaches: StaleMcpCache[] = [];
  for (const [dirName, cache] of caches.entries()) {
    if (!matchedCacheDirs.has(dirName)) {
      staleCaches.push({
        name: dirName,
        tool_count: cache.toolCount,
        schema_bytes: cache.schemaBytes,
        full_schema_tokens: cache.fullSchemaTokens,
      });
    }
  }
  staleCaches.sort((a, b) => b.full_schema_tokens - a.full_schema_tokens || a.name.localeCompare(b.name));

  const globalSummary = summarizeDimension(globalServers);
  const projectSummary = summarizeDimension(projectServers);

  const allActive = [...globalSummary.servers, ...projectSummary.servers].filter((s) => s.enabled);
  const configuredServers = globalSummary.configured_count + projectSummary.configured_count;
  const activeServers = allActive.length;
  const totalTools = globalSummary.tool_count + projectSummary.tool_count;
  const perTurnManifestTokens = globalSummary.per_turn_tokens + projectSummary.per_turn_tokens;
  const fullSchemaTokens = globalSummary.full_schema_tokens + projectSummary.full_schema_tokens;
  const estimatedLazySavingsTokens = Math.max(0, fullSchemaTokens - perTurnManifestTokens);
  const estimatedLazySavingsPct =
    fullSchemaTokens > 0
      ? Math.round((estimatedLazySavingsTokens / fullSchemaTokens) * 1000) / 10
      : 0;

  // 4. Diagnostics
  const globalNames = new Set(globalSummary.servers.map((s) => s.name));
  const shadowDuplicates = Array.from(
    new Set(
      projectSummary.servers
        .filter((s) => globalNames.has(s.name))
        .map((s) => s.name),
    ),
  );

  const dedupedActive = dedupeActiveServersAcrossPlatforms(allActive);
  const functionalOverlaps = detectFunctionalOverlaps(dedupedActive);
  const heavyServers = dedupedActive.filter(
    (s) => s.full_schema_tokens >= MCP_HEAVY_SCHEMA_WARN_TOKENS,
  );
  const criticalHeavyServers = heavyServers.filter(
    (s) => s.full_schema_tokens >= MCP_HEAVY_SCHEMA_ERROR_TOKENS,
  );
  const manyToolServers = dedupedActive.filter(
    (s) => s.tool_count >= MCP_MANY_TOOLS_WARN_COUNT,
  );
  const deadEntrypointServers = allActive.filter((s) => s.dead_entrypoint);
  const zombieServers = dedupedActive.filter((s) => s.zombie_candidate);

  const checks: McpAuditCheck[] = [];
  const recommendations: string[] = [];

  if (heavyServers.length > 0) {
    const isError = criticalHeavyServers.length > 0;
    const listText = heavyServers
      .map((s) => `${s.name} (~${s.full_schema_tokens.toLocaleString()} tok)`)
      .join(", ");
    checks.push({
      id: "mcp_heavy_schema",
      severity: isError ? "error" : "warn",
      title:
        locale === "zh"
          ? `发现重型 MCP Schema (${heavyServers.length} 个服务 >= ${MCP_HEAVY_SCHEMA_WARN_TOKENS.toLocaleString()} tok)`
          : `Heavy MCP schema(s) detected (${heavyServers.length} server(s) >= ${MCP_HEAVY_SCHEMA_WARN_TOKENS.toLocaleString()} tok)`,
      detail:
        locale === "zh"
          ? `以下 MCP 完整工具 Schema 体积较大: ${listText}。每次按需加载或设为 eager 模式都会显著推高上下文开销。`
          : `Heavy full tool schemas: ${listText}. Invoking them via read_file or running in eager mode adds substantial context overhead.`,
      fix_hint:
        locale === "zh"
          ? "确保重型 MCP 保持 lazy 按需加载，避免将其设为 eager 或在单轮中高频全量读取其 JSON Schema。"
          : "Keep heavy MCPs in lazy mode and avoid marking them eager or loading all tool schemas unnecessarily.",
    });
    recommendations.push(
      locale === "zh"
        ? `重型 Schema 优化: ${listText}。建议保持 lazy 模式，或将低频工具拆分为按需 CLI/Skill。`
        : `Heavy MCP schemas (${listText}): keep in lazy mode or move infrequent tools to on-demand CLI/skills.`,
    );
  }

  if (manyToolServers.length > 0) {
    const listText = manyToolServers
      .map((s) => `${s.name} (${s.tool_count} tools)`)
      .join(", ");
    checks.push({
      id: "mcp_many_tools",
      severity: "warn",
      title:
        locale === "zh"
          ? `MCP 工具数量过多 (${manyToolServers.length} 个服务 >= ${MCP_MANY_TOOLS_WARN_COUNT} 个工具)`
          : `High tool count MCP(s) (${manyToolServers.length} server(s) >= ${MCP_MANY_TOOLS_WARN_COUNT} tools)`,
      detail:
        locale === "zh"
          ? `工具数过多会增大每轮 Lazy 清单长度并提高模型选错工具的概率: ${listText}。`
          : `Many tools expand the per-turn Lazy manifest and increase tool-selection ambiguity: ${listText}.`,
      fix_hint:
        locale === "zh"
          ? "按领域拆分 MCP 或仅保留高频核心工具，其余通过 CLI 能力发现按需调用。"
          : "Split oversized MCPs by domain or expose only high-frequency core tools.",
    });
    recommendations.push(
      locale === "zh"
        ? `工具数过多 (${listText}): 建议裁剪低频工具以缩短每轮 Lazy 清单并降低选型歧义。`
        : `High tool count (${listText}): trim low-frequency tools to shrink the per-turn Lazy manifest.`,
    );
  }

  if (shadowDuplicates.length > 0) {
    const dupList = shadowDuplicates.join(", ");
    checks.push({
      id: "mcp_shadow_duplicate",
      severity: "warn",
      title:
        locale === "zh"
          ? `全局与项目级 MCP 重名冲突 (${shadowDuplicates.length} 个)`
          : `Global vs Project MCP shadow duplicate (${shadowDuplicates.length})`,
      detail:
        locale === "zh"
          ? `以下 MCP 同时在全局与项目配置中声明: ${dupList}，可能导致重复加载或作用域覆盖歧义。`
          : `Configured in both Global and Project scopes: ${dupList}. This can cause duplicate manifests or ambiguous overrides.`,
      fix_hint:
        locale === "zh"
          ? "建议仅在单一作用域保留（项目专用放 .mcp.json/.agent/plugins，通用放 ~/.gemini）。"
          : "Keep each MCP in a single scope (project-specific in .mcp.json/.agent/plugins, general-purpose in ~/.gemini).",
    });
    recommendations.push(
      locale === "zh"
        ? `消除作用域重复配置 (${dupList}): 全局与项目不要重复挂载同名 MCP。`
        : `Resolve Global/Project duplicate MCPs (${dupList}) to avoid redundant manifests.`,
    );
  }

  if (functionalOverlaps.length > 0) {
    const overlapText = functionalOverlaps.map((g) => g.join(" + ")).join("; ");
    checks.push({
      id: "mcp_functional_overlap",
      severity: "info",
      title:
        locale === "zh"
          ? `检测到功能重叠的 MCP 组合 (${overlapText})`
          : `Functional MCP overlap detected (${overlapText})`,
      detail:
        locale === "zh"
          ? `同时启用功能重叠的 MCP (${overlapText}) 会叠加每轮清单与工具选择开销。`
          : `Running overlapping MCPs (${overlapText}) adds redundant per-turn manifest and tool-routing overhead.`,
      fix_hint:
        locale === "zh"
          ? "若仅使用其中一套自动化链路，可在 ~/.gemini/mcp-server-enablement.json 中禁用另一套。"
          : "Disable the unused overlapping server in ~/.gemini/mcp-server-enablement.json if only one workflow is needed.",
    });
    recommendations.push(
      locale === "zh"
        ? `功能重叠提示 (${overlapText}): 按当前任务保留主力工具即可，减少每轮清单体积。`
        : `Functional overlap (${overlapText}): disable unused overlapping servers to keep context lean.`,
    );
  }

  if (zombieServers.length > 0) {
    const zombieText = zombieServers
      .map((s) => `${s.name} (~${s.full_schema_tokens.toLocaleString()} tok, 0 calls)`)
      .join(", ");
    checks.push({
      id: "mcp_zombie_server",
      severity: "info",
      title:
        locale === "zh"
          ? `检测到近 7 天零调用的僵尸 MCP (${zombieServers.length} 个)`
          : `Idle/zombie MCP servers with 0 calls in 7d (${zombieServers.length})`,
      detail:
        locale === "zh"
          ? `以下已启用的 MCP 在近 7 天 trace 中 0 次调用，但仍持续占用 Schema/清单空间: ${zombieText}。`
          : `Enabled MCP servers with 0 observed calls in the last 7d trace window: ${zombieText}.`,
      fix_hint:
        locale === "zh"
          ? "建议在 ~/.gemini/mcp-server-enablement.json 中按需禁用，或迁移为项目级按需配置。"
          : "Consider disabling unused servers in ~/.gemini/mcp-server-enablement.json or scoping them per project.",
    });
    recommendations.push(
      locale === "zh"
        ? `清理僵尸 MCP (${zombieServers.map((s) => s.name).join(", ")}): 近 7 天零调用但持续占用上下文，建议禁用。`
        : `Trim idle MCPs (${zombieServers.map((s) => s.name).join(", ")}): 0 calls in 7d while adding context overhead.`,
    );
  }

  if (deadEntrypointServers.length > 0) {
    const deadList = deadEntrypointServers
      .map((s) =>
        s.dead_entrypoint_target ? `${s.name} (${s.dead_entrypoint_target})` : s.name,
      )
      .join(", ");
    checks.push({
      id: "mcp_dead_entrypoint",
      severity: "warn",
      title:
        locale === "zh"
          ? `发现失效的本地 MCP 入口 (${deadEntrypointServers.length} 个)`
          : `Dead local MCP entrypoint(s) detected (${deadEntrypointServers.length})`,
      detail:
        locale === "zh"
          ? `以下已启用的 MCP 指向的本地命令或脚本文件不存在: ${deadList}。`
          : `Enabled MCP server(s) point to a missing local command or script: ${deadList}.`,
      fix_hint:
        locale === "zh"
          ? "请修复其 mcp_config.json 中的 command/args 路径，或删除该失效配置。"
          : "Fix the command/args path in mcp_config.json or remove the stale entry.",
    });
    recommendations.push(
      locale === "zh"
        ? `清理失效入口 (${deadList}): 避免每次启动时尝试拉起不存在的本地服务。`
        : `Remove or fix dead MCP entrypoint(s) (${deadList}).`,
    );
  }

  if (staleCaches.length > 0) {
    const staleList = staleCaches.map((c) => `${c.name} (${c.tool_count} tools)`).join(", ");
    checks.push({
      id: "mcp_stale_cache",
      severity: "info",
      title:
        locale === "zh"
          ? `发现未引用的本地 MCP Schema 缓存 (${staleCaches.length} 个)`
          : `Unreferenced local MCP schema cache(s) (${staleCaches.length})`,
      detail:
        locale === "zh"
          ? `以下缓存目录当前未匹配到已配置的 MCP: ${staleList}。`
          : `Cached schema directories not matched by active/configured servers: ${staleList}.`,
    });
  }

  return {
    locale,
    thresholds: {
      heavy_schema_warn_tokens: MCP_HEAVY_SCHEMA_WARN_TOKENS,
      heavy_schema_error_tokens: MCP_HEAVY_SCHEMA_ERROR_TOKENS,
      many_tools_warn_count: MCP_MANY_TOOLS_WARN_COUNT,
    },
    global: globalSummary,
    project: projectSummary,
    stale_caches: staleCaches,
    combined: {
      configured_servers: configuredServers,
      active_servers: activeServers,
      total_tools: totalTools,
      per_turn_manifest_tokens: perTurnManifestTokens,
      full_schema_tokens: fullSchemaTokens,
      estimated_lazy_savings_tokens: estimatedLazySavingsTokens,
      estimated_lazy_savings_pct: estimatedLazySavingsPct,
    },
    shadow_duplicates: shadowDuplicates,
    functional_overlaps: functionalOverlaps,
    checks,
    recommendations,
  };
}
