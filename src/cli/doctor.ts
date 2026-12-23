import { access, readFile, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detectAuthContext } from "../collectors/auth-detector.js";
import {
  ChannelRegistry,
  loadBundledChannelRegistry,
} from "../collectors/channel-registry.js";
import { getLocalizedBehavior, resolveLocale } from "../i18n.js";
import { checkAgycraftUpdate, getCacheDir, getPackageVersion, getSnapshotsDir } from "../paths.js";
import { analyzeTranscriptStructure } from "../collectors/transcript-meta.js";
import { evaluateSessionLifecycle } from "../analyzers/session-lifecycle.js";
import {
  analyzeRulesAndSkillsHygiene,
  type RulesAndSkillsAuditReport,
} from "../analyzers/rules-hygiene.js";
import { analyzeMcpAudit } from "../analyzers/mcp-audit.js";
import {
  collectAnomalySummary,
  formatAnomalySummaryLines,
  type AnomalySummaryReport,
} from "../analyzers/anomaly-summary.js";
import {
  inspectTelemetryHealth,
  type TelemetryHealthReport,
} from "../analyzers/telemetry-health.js";
import {
  extractTranscriptTailLifecycleMetrics,
  findLatestTranscriptPath,
} from "./hook-check.js";
import {
  queryRollups,
  readRollupCostSummary,
  type AuthChannelCostGroup,
  type CostSummaryWindow,
  type DeprecatedModelInUse,
  type ModelAuthCostRow,
  type RollupWindowCostSummary,
} from "../storage/rollups.js";
import type {
  AuthMode,
  ChannelsSnapshot,
  ModelEntry,
  ModelsSnapshot,
  StatusSnapshot,
} from "../types.js";

const execFileAsync = promisify(execFile);

export type CheckSeverity = "ok" | "warn" | "error" | "info";

export interface DoctorCheckItem {
  id: string;
  category:
    | "runtime"
    | "mcp_config"
    | "auth_env"
    | "network_ssl"
    | "context_hygiene"
    | "cost_usage"
    | "safety_guardrail";
  severity: CheckSeverity;
  title: string;
  detail: string;
  fix_hint?: string;
}

export interface DoctorMcpAuditSummary {
  global_enabled: number;
  project_enabled: number;
  total_tools: number;
  per_turn_manifest_tokens: number;
  full_schema_tokens: number;
  estimated_lazy_savings_tokens: number;
  shadow_duplicates: string[];
  stale_caches_count: number;
}

export interface DoctorReport {
  generated_at: string;
  node_version: string;
  checks: DoctorCheckItem[];
  summary: {
    ok: number;
    warn: number;
    error: number;
    info: number;
  };
  git_safety_guardrail_snippet: string;
  geminiignore_template: string;
  rules_and_skills_audit?: RulesAndSkillsAuditReport;
  mcp_audit?: DoctorMcpAuditSummary;
  anomaly_summary?: AnomalySummaryReport;
  telemetry_health?: TelemetryHealthReport;
}

export interface DoctorOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  mcpConfigPaths?: string[];
  settingsJsonPaths?: string[];
  skipBinaryChecks?: boolean;
  rollupsDir?: string;
  snapshotsDir?: string;
  brainDir?: string | null;
  usageLogPath?: string;
  geminiOtelPath?: string;
  authMode?: AuthMode;
  channels?: ChannelsSnapshot | ChannelRegistry;
  nowMs?: number;
  lang?: string;
  cacheDir?: string;
  pkgVersion?: string;
  statusSnapshot?: StatusSnapshot;
}

export interface DoctorCostOptions {
  window?: CostSummaryWindow;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  rollupsDir?: string;
  usageLogPath?: string;
  geminiOtelPath?: string;
  brainDir?: string | null;
  historyPath?: string | null;
  cliLogDir?: string | null;
  saltPath?: string;
  snapshotsDir?: string;
  nowMs?: number;
}

export interface DoctorCostReport {
  generated_at: string;
  window: CostSummaryWindow;
  data_source: "rollups" | "memory_fallback";
  auth_groups: AuthChannelCostGroup[];
  by_model_auth: ModelAuthCostRow[];
  deprecated_models_in_use: DeprecatedModelInUse[];
  rate_limit_429_count: number;
  total_requests: number;
  total_tokens: number;
  notes: string[];
}

const SENSITIVE_KEY_RE = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;

export const GIT_SAFETY_GUARDRAIL_SNIPPET = `# Git Safety Guardrail (add to AGENTS.md or GEMINI.md)
- NEVER run destructive git commands (\`git push --force\`, \`git reset --hard\`, \`git clean -fd\`, \`git checkout -- .\`) without explicit user confirmation.
- NEVER delete files outside the current workspace or run \`rm -rf\` on broad paths.
- Always run \`git status\` and \`git diff --stat\` before committing or staging changes.`;

export const GEMINIIGNORE_TEMPLATE = `# Recommended .geminiignore to prevent context bloat & 504 timeouts
# JS/TS & Web
node_modules/
dist/
build/
.next/
.astro/
coverage/
*.lock
package-lock.json
pnpm-lock.yaml
yarn.lock
*.min.js
*.map

# Python & Data Engineering
.venv/
venv/
__pycache__/
.pytest_cache/
.mypy_cache/
.ruff_cache/
data/
logs/
tmp/
*.parquet
*.sqlite
*.db
*.log

# VCS
.git/
`;

async function loadOfflineModelsSnapshot(
  snapshotsDir?: string,
): Promise<{ models: ModelEntry[]; normalization_rules?: ModelsSnapshot["normalization_rules"] }> {
  const dir = snapshotsDir ?? getSnapshotsDir();
  try {
    const raw = await readFile(join(dir, "models.json"), "utf8");
    const parsed = JSON.parse(raw) as ModelsSnapshot;
    return {
      models: Array.isArray(parsed.models) ? parsed.models : [],
      normalization_rules: parsed.normalization_rules,
    };
  } catch {
    return { models: [] };
  }
}

export async function loadCachedOrBundledStatusSnapshot(
  cacheDir?: string,
  snapshotsDir?: string,
): Promise<StatusSnapshot | null> {
  const candidates = [
    join(cacheDir ?? getCacheDir(), "status.json"),
    join(snapshotsDir ?? getSnapshotsDir(), "status.json"),
  ];
  for (const filePath of candidates) {
    try {
      const raw = await readFile(filePath, "utf8");
      return JSON.parse(raw) as StatusSnapshot;
    } catch {
      continue;
    }
  }
  return null;
}

function formatChannelSummaryText(winSummary: RollupWindowCostSummary): string {
  if (winSummary.by_auth_channel.length === 0) {
    return "no usage recorded";
  }
  return winSummary.by_auth_channel
    .map((g) => {
      const usd = `$${g.estimated_total_usd.toFixed(2)}`;
      if (g.auth_mode === "google_oauth") {
        return `Shadow Cost (Shared Quota Pressure): ~${usd} equiv`;
      }
      if (g.auth_mode === "gcp_adc" || g.auth_mode === "api_key") {
        return `Estimated GCP / API Spend: ~${usd} est.`;
      }
      return `Unattributed Est.: ~${usd}`;
    })
    .join(" | ");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectBinaryVersion(
  cmd: string,
  args: string[] = ["--version"],
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 2500 });
    const firstLine = stdout.trim().split("\n")[0]?.trim() ?? "";
    return firstLine.slice(0, 64) || null;
  } catch {
    return null;
  }
}

/**
 * Inspects JSON config structure ONLY. Never reads or echoes secret/token/key values.
 */
async function inspectJsonConfig(
  filePath: string,
  kind: "mcp_config" | "settings",
): Promise<DoctorCheckItem[]> {
  const checks: DoctorCheckItem[] = [];
  if (!(await fileExists(filePath))) {
    return checks;
  }

  let parsed: unknown;
  try {
    const raw = await readFile(filePath, "utf8");
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid JSON syntax";
    checks.push({
      id: `${kind}_syntax_error`,
      category: "mcp_config",
      severity: "error",
      title: `Invalid JSON syntax in ${kind === "mcp_config" ? "mcp_config.json" : "settings.json"}`,
      detail: `Parse error: ${msg.slice(0, 120)}`,
      fix_hint: "Validate trailing commas, quotes, and braces with `jq . <file>`.",
    });
    return checks;
  }

  checks.push({
    id: `${kind}_syntax_ok`,
    category: "mcp_config",
    severity: "ok",
    title: `${kind === "mcp_config" ? "mcp_config.json" : "settings.json"} JSON syntax valid`,
    detail: "Parsed cleanly.",
  });

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return checks;
  }

  const root = parsed as Record<string, unknown>;
  const serversObj = root["mcpServers"];
  if (serversObj && typeof serversObj === "object" && !Array.isArray(serversObj)) {
    const serverEntries = Object.entries(serversObj as Record<string, unknown>);
    const serverCount = serverEntries.length;

    if (serverCount > 8) {
      checks.push({
        id: "mcp_server_bloat",
        category: "context_hygiene",
        severity: "warn",
        title: `High mounted MCP server count (${serverCount})`,
        detail: `${serverCount} MCP servers inject many tool schemas into every turn, accelerating 5h/7d quota burn.`,
        fix_hint: "Disable unused MCP servers or split specialized workflows into on-demand SKILL.md files.",
      });
    } else {
      checks.push({
        id: "mcp_server_count_ok",
        category: "context_hygiene",
        severity: "ok",
        title: `Mounted MCP server count healthy (${serverCount})`,
        detail: `${serverCount} configured MCP server(s).`,
      });
    }

    for (const [serverName, cfg] of serverEntries) {
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        continue;
      }
      const serverCfg = cfg as Record<string, unknown>;
      const safeName = serverName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);

      // Check url vs httpUrl mismatch
      const hasUrl = typeof serverCfg["url"] === "string";
      const hasHttpUrl = typeof serverCfg["httpUrl"] === "string";
      if (hasUrl && hasHttpUrl) {
        checks.push({
          id: `mcp_transport_conflict_${safeName}`,
          category: "mcp_config",
          severity: "error",
          title: `MCP server "${safeName}" sets both "url" and "httpUrl"`,
          detail: "Use 'url' for SSE transport OR 'httpUrl' for Streamable HTTP, never both.",
          fix_hint: `Remove one of 'url' or 'httpUrl' in mcpServers.${safeName} and verify with \`gemini mcp list\`.`,
        });
      } else if (hasUrl) {
        const urlStr = String(serverCfg["url"]);
        if (urlStr.includes("/mcp") && !urlStr.includes("/sse")) {
          checks.push({
            id: `mcp_url_mismatch_${safeName}`,
            category: "mcp_config",
            severity: "warn",
            title: `Possible url vs httpUrl mismatch on "${safeName}"`,
            detail: "Endpoint looks like Streamable HTTP (/mcp) but uses legacy SSE key 'url'.",
            fix_hint: `Rename key "url" -> "httpUrl" in mcpServers.${safeName} if the server uses Streamable HTTP.`,
          });
        }
      } else if (hasHttpUrl) {
        const httpUrlStr = String(serverCfg["httpUrl"]);
        if (httpUrlStr.includes("/sse")) {
          checks.push({
            id: `mcp_httpurl_mismatch_${safeName}`,
            category: "mcp_config",
            severity: "warn",
            title: `Possible httpUrl vs url mismatch on "${safeName}"`,
            detail: "Endpoint looks like SSE (/sse) but uses Streamable HTTP key 'httpUrl'.",
            fix_hint: `Rename key "httpUrl" -> "url" in mcpServers.${safeName} if the server uses SSE.`,
          });
        }
      }

      // Check env keys for *TOKEN*/*KEY*/*SECRET* stripping risk (NAMES ONLY, NEVER VALUES)
      const envBlock = serverCfg["env"];
      if (envBlock && typeof envBlock === "object" && !Array.isArray(envBlock)) {
        const sensitiveKeyCount = Object.keys(envBlock as Record<string, unknown>).filter(
          (k) => SENSITIVE_KEY_RE.test(k),
        ).length;
        if (sensitiveKeyCount > 0) {
          checks.push({
            id: `mcp_env_explicit_${safeName}`,
            category: "mcp_config",
            severity: "info",
            title: `MCP server "${safeName}" defines ${sensitiveKeyCount} explicit credential env key(s)`,
            detail: "Explicit env keys are present (values not inspected or logged).",
          });
        }
      }
    }
  }

  return checks;
}

/**
 * Runs offline preflight & hygiene checks.
 * PRIVACY RED LINE: Only inspects boolean existence, structural syntax, and byte counts.
 * NEVER reads, retains, or prints secret/token/key values or credential files.
 */
export async function runDoctor(options?: DoctorOptions): Promise<DoctorReport> {
  const cwd = options?.cwd ?? process.cwd();
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const locale = resolveLocale(options?.lang, env);
  const registry =
    options?.channels instanceof ChannelRegistry
      ? options.channels
      : options?.channels
        ? ChannelRegistry.fromSnapshot(options.channels)
        : loadBundledChannelRegistry(options?.snapshotsDir);
  const authContext = await detectAuthContext({
    homeDir: home,
    env,
    registry,
    nowMs: options?.nowMs,
  });
  const targetChannelId =
    options?.authMode && options.authMode !== "unknown"
      ? registry.resolveChannelId(options.authMode)
      : (authContext.active_channel_id ?? registry.resolveChannelId(authContext.active_auth_mode));
  const activeChannel =
    targetChannelId && targetChannelId !== "unknown"
      ? registry.getChannel(targetChannelId)
      : undefined;
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js version check (Node 20+ supported, Node 22+ LTS recommended)
  const nodeVersion = process.version;
  const major = Number(nodeVersion.replace(/^v/, "").split(".")[0] ?? "0");
  checks.push({
    id: "node_version",
    category: "runtime",
    severity: major >= 20 ? "ok" : "warn",
    title: `Node.js ${nodeVersion}`,
    detail:
      major >= 22
        ? "Node 22+ runtime detected."
        : major >= 20
          ? "Node 20+ runtime supported (Node 22+ LTS recommended for latest Gemini CLI)."
          : "Node.js >= 20.0.0 is required for agycraft-mcp (Node 22+ LTS recommended).",
    fix_hint: major >= 20 ? undefined : "Upgrade Node.js to v20 LTS or v22 LTS.",
  });

  // 2. AGY & Gemini CLI binary presence
  if (!options?.skipBinaryChecks) {
    const [geminiVer, agyVer] = await Promise.all([
      detectBinaryVersion("gemini", ["--version"]),
      detectBinaryVersion("agy", ["--version"]),
    ]);
    checks.push({
      id: "gemini_cli_version",
      category: "runtime",
      severity: geminiVer ? "ok" : "info",
      title: geminiVer ? `Gemini CLI detected (${geminiVer})` : "Gemini CLI not found on PATH",
      detail: geminiVer
        ? "Gemini CLI binary is reachable."
        : "Optional (Enterprise / paid API key workflows only; personal tier sunset Jun 2026 — use Antigravity CLI `agy` for personal workflows): install with `npm i -g @google/gemini-cli`.",
    });
    checks.push({
      id: "agy_cli_version",
      category: "runtime",
      severity: agyVer ? "ok" : "info",
      title: agyVer ? `Antigravity CLI detected (${agyVer})` : "Antigravity CLI (`agy`) not found on PATH",
      detail: agyVer
        ? "Antigravity CLI binary is reachable."
        : "If using Antigravity IDE only, CLI binary on PATH is optional.",
    });
  }

  // 3. mcp_config.json & settings.json syntax / transport checks
  const mcpPaths = options?.mcpConfigPaths ?? [
    join(home, ".gemini", "antigravity", "mcp_config.json"),
    join(cwd, "mcp_config.json"),
  ];
  const settingsPaths = options?.settingsJsonPaths ?? [
    join(home, ".gemini", "settings.json"),
    join(cwd, ".gemini", "settings.json"),
  ];

  let foundAnyConfig = false;
  for (const p of mcpPaths) {
    const res = await inspectJsonConfig(p, "mcp_config");
    if (res.length > 0) {
      foundAnyConfig = true;
      checks.push(...res);
    }
  }
  for (const p of settingsPaths) {
    const res = await inspectJsonConfig(p, "settings");
    if (res.length > 0) {
      foundAnyConfig = true;
      checks.push(...res);
    }
  }
  if (!foundAnyConfig) {
    checks.push({
      id: "no_mcp_config_found",
      category: "mcp_config",
      severity: "info",
      title: "No local mcp_config.json or settings.json found in default locations",
      detail: "Run `npx agycraft-mcp setup` to view copyable MCP & OTel setup snippets.",
    });
  }

  // 4. Environment variable hygiene (BOOLEAN EXISTENCE ONLY — NEVER READ/PRINT VALUES)
  const hasGeminiApiKey = Boolean(env["GEMINI_API_KEY"] || env["GOOGLE_API_KEY"]);
  const hasGcpProject = Boolean(env["GOOGLE_CLOUD_PROJECT"]);
  if (hasGeminiApiKey && hasGcpProject) {
    checks.push({
      id: "auth_env_dual_set",
      category: "auth_env",
      severity: "warn",
      title: "Both API Key env and GOOGLE_CLOUD_PROJECT are set",
      detail:
        "Mixing API Key auth with Vertex/OAuth project env can trigger 403 Permission Denied or ACCESS_TOKEN_TYPE_UNSUPPORTED.",
      fix_hint:
        "Unset the unused auth method in your shell profile (`unset GEMINI_API_KEY` or `unset GOOGLE_CLOUD_PROJECT`).",
    });
  } else {
    checks.push({
      id: "auth_env_boolean_ok",
      category: "auth_env",
      severity: "ok",
      title: "Auth environment variables checked (boolean presence only)",
      detail: `GEMINI_API_KEY/GOOGLE_API_KEY set: ${hasGeminiApiKey}, GOOGLE_CLOUD_PROJECT set: ${hasGcpProject}.`,
    });
  }

  // 4b. Multi-channel auth isolation check (driven by ChannelRegistry)
  const detectedChannelIds = authContext.detected_channels ?? authContext.detected_modes;
  if (authContext.has_mixed_auth) {
    const channelHints = detectedChannelIds
      .map((id) => {
        const ch = registry.getChannel(id);
        const conflicts = authContext.env_conflicts?.[id] ?? [];
        const iso = ch?.definition.recommended_behaviors.isolation_commands.join(" && ");
        return ch
          ? `${id}${conflicts.length > 0 ? ` (conflicts: ${conflicts.join(", ")})` : ""}${iso ? ` -> ${iso}` : ""}`
          : id;
      })
      .join(" | ");
    const verifyHint = activeChannel?.definition.recommended_behaviors.verify_command;
    checks.push({
      id: "auth_mixed_isolation",
      category: "auth_env",
      severity: "warn",
      title: `Mixed auth channels detected (${detectedChannelIds.join(", ")})`,
      detail: authContext.isolation_note,
      fix_hint: `Isolate active channel: ${channelHints}${verifyHint ? ` | Verify: ${verifyHint}` : ""}`,
    });
  } else if (activeChannel) {
    checks.push({
      id: "auth_mixed_isolation",
      category: "auth_env",
      severity: "ok",
      title: `Auth channel isolated (${activeChannel.channelId})`,
      detail: `${activeChannel.definition.display_name} (${activeChannel.definition.billing_model}, window: ${activeChannel.definition.quota_reset_policy.window_type}).`,
      fix_hint: activeChannel.definition.recommended_behaviors.verify_command,
    });
  } else {
    checks.push({
      id: "auth_mixed_isolation",
      category: "auth_env",
      severity: "info",
      title: "No active local auth channel detected",
      detail: authContext.isolation_note,
    });
  }

  // Check for *TOKEN*/*KEY*/*SECRET* env stripping warning in CLI subprocesses
  const sensitiveEnvCount = Object.keys(env).filter((k) =>
    SENSITIVE_KEY_RE.test(k),
  ).length;
  if (sensitiveEnvCount > 0) {
    checks.push({
      id: "env_stripping_warning",
      category: "auth_env",
      severity: "info",
      title: `Detected ${sensitiveEnvCount} shell env var(s) matching *TOKEN*/*KEY*/*SECRET*`,
      detail:
        "Gemini CLI & AGY sanitize/strip *TOKEN*/*KEY*/*SECRET* env vars from child MCP servers by default (values not inspected).",
      fix_hint:
        "If an MCP server requires a specific variable, pass it explicitly in that server's `env` block in mcp_config.json / settings.json.",
    });
  }

  // 5. Proxy & NODE_EXTRA_CA_CERTS presence (BOOLEAN & READABILITY ONLY)
  const hasProxy = Boolean(
    env["HTTP_PROXY"] ||
      env["HTTPS_PROXY"] ||
      env["http_proxy"] ||
      env["https_proxy"],
  );
  const caCertPath = env["NODE_EXTRA_CA_CERTS"];
  const hasCaCert = Boolean(caCertPath);

  if (hasProxy && !hasCaCert) {
    checks.push({
      id: "proxy_without_ca_certs",
      category: "network_ssl",
      severity: "warn",
      title: "HTTP(S)_PROXY is set without NODE_EXTRA_CA_CERTS",
      detail:
        "Corporate SSL-inspecting proxies often cause `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` in Node.js.",
      fix_hint:
        "If behind a corporate TLS proxy, export `NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem`.",
    });
  } else if (hasCaCert && caCertPath) {
    const readable = await fileExists(caCertPath);
    checks.push({
      id: "node_extra_ca_certs_check",
      category: "network_ssl",
      severity: readable ? "ok" : "error",
      title: readable
        ? "NODE_EXTRA_CA_CERTS is set and readable"
        : "NODE_EXTRA_CA_CERTS points to an unreadable or missing file",
      detail: readable
        ? "Custom CA bundle is readable by Node.js."
        : "Node.js will ignore or fail TLS verification when NODE_EXTRA_CA_CERTS is unreadable.",
      fix_hint: readable
        ? undefined
        : "Verify the CA certificate path and file permissions (`chmod 644`).",
    });
  } else {
    checks.push({
      id: "network_ssl_ok",
      category: "network_ssl",
      severity: "ok",
      title: "No proxy/SSL misconfiguration detected",
      detail: "Direct HTTPS connection environment.",
    });
  }

  // 6. Context hygiene: .geminiignore check
  const hasGeminiIgnore = await fileExists(join(cwd, ".geminiignore"));
  checks.push({
    id: "geminiignore_check",
    category: "context_hygiene",
    severity: hasGeminiIgnore ? "ok" : "warn",
    title: hasGeminiIgnore
      ? ".geminiignore found in workspace"
      : "Missing .geminiignore in current workspace",
    detail: hasGeminiIgnore
      ? "Workspace ignore rules help prevent lockfile/build-artifact context bloat."
      : "Without .geminiignore, lockfiles and build outputs can bloat context and trigger 504 timeouts or quota burn.",
    fix_hint: hasGeminiIgnore
      ? undefined
      : "Create a `.geminiignore` file using the recommended template below.",
  });

  // 7. Global rules token bloat estimate (byte size -> ~chars/4, never reads/prints contents)
  const ruleCandidates = [
    { label: "~/.gemini/GEMINI.md", path: join(home, ".gemini", "GEMINI.md") },
    { label: "./GEMINI.md", path: join(cwd, "GEMINI.md") },
    { label: "./AGENTS.md", path: join(cwd, "AGENTS.md") },
  ];
  let totalRuleBytes = 0;
  let foundRuleFiles = 0;
  for (const candidate of ruleCandidates) {
    try {
      const s = await stat(candidate.path);
      if (s.isFile()) {
        totalRuleBytes += s.size;
        foundRuleFiles += 1;
      }
    } catch {
      // ignore missing
    }
  }
  const estimatedRuleTokens = Math.ceil(totalRuleBytes / 4);
  if (estimatedRuleTokens > 3000) {
    const channelHint = activeChannel
      ? ` Active channel (${activeChannel.channelId}): ${getLocalizedBehavior(activeChannel.definition.recommended_behaviors, "kv_cache_guidance", locale) ?? activeChannel.definition.recommended_behaviors.kv_cache_guidance}`
      : "";
    checks.push({
      id: "global_rules_bloat",
      category: "context_hygiene",
      severity: "warn",
      title: `Global rules token bloat (~${estimatedRuleTokens} tokens across ${foundRuleFiles} file(s))`,
      detail:
        activeChannel?.definition.quota_reset_policy.window_type === "rolling_5h_7d"
          ? "Large always-loaded rule files are re-sent on every single turn and inflate 5h/7d token consumption."
          : "Large always-loaded rule files are re-sent on every single turn and increase per-turn input token spend.",
      fix_hint: `Keep global rules under ~2,000 tokens and move domain-specific instructions into on-demand SKILL.md files.${channelHint}`,
    });
  } else {
    checks.push({
      id: "global_rules_ok",
      category: "context_hygiene",
      severity: "ok",
      title: `Global rules size healthy (~${estimatedRuleTokens} tokens across ${foundRuleFiles} file(s))`,
      detail: "Baseline instruction overhead is lean.",
    });
  }

  // 7b. Full-scope Rules & Skills Hygiene Audit (CJK/ASCII-aware, frontmatter split, shadow & oversize checks)
  const rulesAndSkillsAudit = await analyzeRulesAndSkillsHygiene({
    cwd,
    homeDir: home,
    locale,
  });
  for (const auditCheck of rulesAndSkillsAudit.checks) {
    checks.push({
      id: auditCheck.id,
      category: "context_hygiene",
      severity: auditCheck.severity,
      title: auditCheck.title,
      detail: auditCheck.detail,
      ...(auditCheck.fix_hint ? { fix_hint: auditCheck.fix_hint } : {}),
    });
  }

  // 7c. Static MCP Audit (Global vs Project, zero subprocesses)
  const mcpAuditReport = await analyzeMcpAudit({
    cwd,
    homeDir: home,
    locale,
  });
  for (const mcpCheck of mcpAuditReport.checks) {
    if (mcpCheck.id === "mcp_heavy_schema" || mcpCheck.id === "mcp_shadow_duplicate") {
      checks.push({
        id: mcpCheck.id,
        category: "context_hygiene",
        severity: mcpCheck.severity,
        title: mcpCheck.title,
        detail: mcpCheck.detail,
        ...(mcpCheck.fix_hint ? { fix_hint: mcpCheck.fix_hint } : {}),
      });
    }
  }
  const mcpAuditSummary: DoctorMcpAuditSummary = {
    global_enabled: mcpAuditReport.global.enabled_count,
    project_enabled: mcpAuditReport.project.enabled_count,
    total_tools: mcpAuditReport.combined.total_tools,
    per_turn_manifest_tokens: mcpAuditReport.combined.per_turn_manifest_tokens,
    full_schema_tokens: mcpAuditReport.combined.full_schema_tokens,
    estimated_lazy_savings_tokens: mcpAuditReport.combined.estimated_lazy_savings_tokens,
    shadow_duplicates: mcpAuditReport.shadow_duplicates,
    stale_caches_count: mcpAuditReport.stale_caches.length,
  };

  // 8. Offline, zero-write, lock-free rollup cost_summary & deprecated model alerts
  const modelsSnapshot = await loadOfflineModelsSnapshot(options?.snapshotsDir);
  const costSummary = await readRollupCostSummary({
    rollupsDir: options?.rollupsDir,
    models: modelsSnapshot.models,
    normalizationRules: modelsSnapshot.normalization_rules,
    nowMs: options?.nowMs,
  });

  if (!costSummary.has_cache) {
    checks.push({
      id: "cost_summary",
      category: "cost_usage",
      severity: "info",
      title: "Cost summary: no local rollups cache yet",
      detail:
        "No cached rollups/hourly/*.json found (zero-scan fast path). Run 'agycraft-mcp doctor --cost' or call MCP usage tools to warm local stats.",
    });
  } else {
    const w5h = costSummary.windows["5h"];
    const w24h = costSummary.windows["24h"];
    const has429 = w5h.rate_limit_429_count > 0;
    checks.push({
      id: "cost_summary",
      category: "cost_usage",
      severity: has429 ? "warn" : "ok",
      title: has429
        ? `Cost summary (5h: ${w5h.total_requests} reqs, ${w5h.rate_limit_429_count} x 429; 24h: ${w24h.total_requests} reqs)`
        : `Cost summary (5h: ${w5h.total_requests} reqs | 24h: ${w24h.total_requests} reqs)`,
      detail: `5h -> ${formatChannelSummaryText(w5h)} || 24h -> ${formatChannelSummaryText(w24h)}`,
      ...(has429
        ? {
            fix_hint: activeChannel
              ? `429 rate limits detected in last 5h (${activeChannel.channelId}): ${getLocalizedBehavior(activeChannel.definition.recommended_behaviors, "throttling_guidance", locale) ?? activeChannel.definition.recommended_behaviors.throttling_guidance}`
              : "429 rate limits detected in last 5h. Run `npx agycraft-mcp preflight` to inspect live upstream status.json.",
          }
        : {}),
    });

    if (w24h.deprecated_models_in_use.length > 0) {
      const depList = w24h.deprecated_models_in_use
        .map(
          (d) =>
            `${d.model} (${d.lifecycle}${d.deprecated_date ? `, deprecated ${d.deprecated_date}` : ""})`,
        )
        .join("; ");
      const hints = w24h.deprecated_models_in_use
        .map((d) =>
          d.replacement_model_id
            ? `${d.model} -> ${d.replacement_model_id}`
            : `${d.model} -> migrate to active model`,
        )
        .join("; ");
      checks.push({
        id: "deprecated_model_in_use",
        category: "cost_usage",
        severity: "warn",
        title: `Deprecated/removed model(s) detected in last 24h (${w24h.deprecated_models_in_use.length})`,
        detail: `Used recently: ${depList}.`,
        fix_hint: `Migrate to recommended replacements: ${hints}.`,
      });
    }
  }

  // 8b. Latest session redundant tool-call & context-watermark check (offline, zero-plaintext)
  const effectiveBrainDir =
    options?.brainDir !== undefined
      ? options.brainDir
      : options?.homeDir
        ? join(options.homeDir, ".gemini", "antigravity-cli", "brain")
        : undefined;
  const latestTranscript = await findLatestTranscriptPath(effectiveBrainDir);
  if (!latestTranscript) {
    checks.push({
      id: "session_redundant_tool_calls",
      category: "context_hygiene",
      severity: "info",
      title: "Session tool-call hygiene: no local AGY transcript found",
      detail:
        "No active transcript.jsonl found to audit redundant file re-reads or polling duplicates.",
    });
    checks.push({
      id: "session_context_watermark",
      category: "cost_usage",
      severity: "info",
      title: "Session context watermark: no active transcript found",
      detail:
        "No active transcript.jsonl found to inspect per-request token watermarks (160K/240K/360K).",
    });
  } else {
    const [transcriptMeta, tailMetrics] = await Promise.all([
      analyzeTranscriptStructure(latestTranscript),
      extractTranscriptTailLifecycleMetrics(latestTranscript, {
        nowMs: options?.nowMs,
      }),
    ]);

    const redundantReads = transcriptMeta.redundant_read_file_count ?? 0;
    const redundantReadPct = transcriptMeta.redundant_read_file_pct ?? 0;
    const pollingDups = transcriptMeta.polling_dup_count ?? 0;
    const pollingDupPct = transcriptMeta.polling_dup_rate_pct ?? 0;
    const hasRedundancyRisk =
      (redundantReadPct >= 20 && redundantReads >= 5) ||
      (pollingDupPct >= 15 && pollingDups >= 5);

    checks.push({
      id: "session_redundant_tool_calls",
      category: "context_hygiene",
      severity: hasRedundancyRisk ? "warn" : "ok",
      title: hasRedundancyRisk
        ? `Redundant tool calls detected in latest session (${redundantReads} re-reads / ${pollingDups} exact dups)`
        : "Latest session tool-call redundancy is healthy",
      detail: `Redundant unedited read_file: ${redundantReads} (${redundantReadPct}%); exact-duplicate polling calls: ${pollingDups} (${pollingDupPct}% across ${transcriptMeta.tool_call_count} tool calls).`,
      ...(hasRedundancyRisk
        ? {
            fix_hint:
              "Use `quick_outline` + targeted line ranges instead of re-reading unchanged files, and avoid polling `manage_task` / `call_mcp_tool` / `read_board` in loops.",
          }
        : {}),
    });

    if (tailMetrics && tailMetrics.current_input_tokens > 0) {
      const { decision } = evaluateSessionLifecycle(tailMetrics, undefined, {
        nowMs: options?.nowMs,
        locale,
      });
      const highWatermark = decision.action !== "HOLD_CACHE";
      const kTokens = Math.round(tailMetrics.current_input_tokens / 1000);
      checks.push({
        id: "session_context_watermark",
        category: "cost_usage",
        severity: highWatermark ? "warn" : "ok",
        title: highWatermark
          ? `Latest session context watermark elevated (~${kTokens}K tokens -> ${decision.action})`
          : `Latest session context watermark healthy (~${kTokens}K tokens, ${tailMetrics.recent_cache_hit_pct}% KV hit)`,
        detail: `Current input: ${tailMetrics.current_input_tokens.toLocaleString()} tokens | Recent KV cache hit: ${tailMetrics.recent_cache_hit_pct}% | Lifecycle: ${decision.action} (${decision.reason_code}).`,
        ...(highWatermark && decision.message
          ? { fix_hint: decision.message }
          : {}),
      });
    } else {
      checks.push({
        id: "session_context_watermark",
        category: "cost_usage",
        severity: "info",
        title: "Session context watermark: no token telemetry in latest transcript",
        detail:
          "Latest transcript.jsonl has no per-request input/cache token fields yet.",
      });
    }
  }

  // 9. Self-update check (offline cached/bundled status.json)
  const statusSnap =
    options?.statusSnapshot ??
    (await loadCachedOrBundledStatusSnapshot(options?.cacheDir, options?.snapshotsDir));
  if (statusSnap?.latest_versions) {
    const updateNotice = checkAgycraftUpdate(
      statusSnap.latest_versions,
      options?.pkgVersion ?? getPackageVersion(),
    );
    if (updateNotice) {
      checks.push({
        id: "agycraft_mcp_update",
        category: "runtime",
        severity: "info",
        title: `Update available: ${updateNotice.current_version} -> ${updateNotice.latest_version}`,
        detail: `A newer version of agycraft-mcp (${updateNotice.latest_version}) is available (current: ${updateNotice.current_version}).`,
        fix_hint: "Run `npx -y agycraft-mcp@latest` to use the latest version.",
      });
    }
  }

  // 9.5 Anomaly offline summary & optional agy-fast bridge probe
  const anomalySummary = await collectAnomalySummary({
    homeDir: home,
    env,
    nowMs: options?.nowMs,
    locale,
  });
  if (
    anomalySummary.active_count > 0 ||
    anomalySummary.total_markers > 0 ||
    anomalySummary.agy_fast_bridge.detected
  ) {
    const bridge = anomalySummary.agy_fast_bridge;
    const severity: CheckSeverity =
      anomalySummary.active_count > 0
        ? "warn"
        : bridge.detected && bridge.status === "degraded"
          ? "warn"
          : anomalySummary.total_markers > 0
            ? "info"
            : "ok";
    const fixHint =
      anomalySummary.active_count > 0
        ? "Review recent TTFT spikes, KV cache drops, or 429 limits before continuing heavy turns."
        : (bridge.recommendation ?? undefined);
    checks.push({
      id: "anomaly_bridge_summary",
      category: "context_hygiene",
      severity,
      title: `Anomaly summary: ${anomalySummary.active_count} active / ${anomalySummary.expired_count} expired${bridge.detected ? ` (agy-fast: ${bridge.status})` : ""}`,
      detail: `${anomalySummary.state_dir_label}${bridge.detected ? ` — ${bridge.message}` : ""}`,
      ...(fixHint ? { fix_hint: fixHint } : {}),
    });
  }

  // 9.6 AGY usage hook & Gemini CLI OTel telemetry health check
  const telemetryHealth = await inspectTelemetryHealth({
    homeDir: home,
    env,
    usageLogPath: options?.usageLogPath,
    geminiOtelPath: options?.geminiOtelPath,
    nowMs: options?.nowMs,
    lang: locale,
  });
  checks.push(...telemetryHealth.checks);

  // 10. Safety guardrail check
  checks.push({
    id: "git_safety_guardrail",
    category: "safety_guardrail",
    severity: "info",
    title: "Git safety guardrail template available",
    detail:
      "Add the non-destructive Git safety snippet below to GEMINI.md / AGENTS.md to prevent accidental force-pushes or hard resets.",
  });

  const summary = {
    ok: checks.filter((c) => c.severity === "ok").length,
    warn: checks.filter((c) => c.severity === "warn").length,
    error: checks.filter((c) => c.severity === "error").length,
    info: checks.filter((c) => c.severity === "info").length,
  };

  return {
    generated_at: new Date().toISOString(),
    node_version: nodeVersion,
    checks,
    summary,
    git_safety_guardrail_snippet: GIT_SAFETY_GUARDRAIL_SNIPPET,
    geminiignore_template: GEMINIIGNORE_TEMPLATE,
    rules_and_skills_audit: rulesAndSkillsAudit,
    mcp_audit: mcpAuditSummary,
    anomaly_summary: anomalySummary,
    telemetry_health: telemetryHealth,
  };
}

const GITHUB_STAR_HINT =
  "Helpful? Star us on GitHub: https://github.com/YuchengWang/agycraft-mcp";

export function formatDoctorReport(report: DoctorReport): string {
  const icon: Record<CheckSeverity, string> = {
    ok: "[OK]",
    warn: "[WARN]",
    error: "[ERR]",
    info: "[INFO]",
  };
  const lines: string[] = [
    "agycraft-mcp doctor (100% local, zero secret values inspected)",
    "================================================================",
  ];

  for (const check of report.checks) {
    lines.push(`${icon[check.severity]} ${check.title}`);
    lines.push(`     ${check.detail}`);
    if (check.fix_hint) {
      lines.push(`     Fix: ${check.fix_hint}`);
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.error} error, ${report.summary.info} info`,
  );
  lines.push("");
  lines.push("--- Recommended Git Safety Guardrail Snippet ---");
  lines.push(report.git_safety_guardrail_snippet);

  const missingIgnore = report.checks.some(
    (c) => c.id === "geminiignore_check" && c.severity === "warn",
  );
  if (missingIgnore) {
    lines.push("");
    lines.push("--- Recommended .geminiignore Template ---");
    lines.push(report.geminiignore_template.trimEnd());
  }

  const audit = report.rules_and_skills_audit;
  if (audit && (audit.top_resident_items.length > 0 || audit.recommendations.length > 0)) {
    lines.push("");
    lines.push(
      `--- Rules & Skills Audit (resident ~${audit.totals.resident_tokens.toLocaleString()} tok across ${audit.totals.rule_files} rule(s), ${audit.totals.skill_files} skill(s)) ---`,
    );
    for (const item of audit.top_resident_items) {
      const kindTag = item.kind === "skill" ? "skill-fm" : "rule";
      lines.push(
        `  - ${item.label} [${kindTag}]: ~${item.resident_tokens.toLocaleString()} tok (${item.bytes} B)`,
      );
    }
    if (audit.recommendations.length > 0) {
      lines.push("  Recommendations:");
      for (const rec of audit.recommendations) {
        lines.push(`    * ${rec}`);
      }
    }
  }

  const anomaly = report.anomaly_summary;
  if (
    anomaly &&
    (anomaly.total_markers > 0 ||
      anomaly.active_count > 0 ||
      anomaly.agy_fast_bridge.detected)
  ) {
    lines.push("");
    lines.push(...formatAnomalySummaryLines(anomaly, "en"));
  }

  lines.push("", GITHUB_STAR_HINT);
  return lines.join("\n");
}

export async function runDoctorCost(
  options?: DoctorCostOptions,
): Promise<DoctorCostReport> {
  const window: CostSummaryWindow = options?.window ?? "24h";
  const nowMs = options?.nowMs ?? Date.now();
  const [modelsSnapshot, authContext] = await Promise.all([
    loadOfflineModelsSnapshot(options?.snapshotsDir),
    detectAuthContext({
      homeDir: options?.homeDir,
      env: options?.env,
    }),
  ]);

  const rollupRes = await queryRollups({
    rollupsDir: options?.rollupsDir,
    usageLogPath: options?.usageLogPath,
    geminiOtelPath: options?.geminiOtelPath,
    brainDir: options?.brainDir,
    historyPath: options?.historyPath,
    cliLogDir: options?.cliLogDir,
    saltPath: options?.saltPath,
    models: modelsSnapshot.models,
    normalizationRules: modelsSnapshot.normalization_rules,
    window,
    granularity: "hourly",
    product: "all",
    scope: "global",
    authMode: "all",
    readonly: true,
    coldBrainDays: 1,
    transcriptAuthMode: authContext.active_auth_mode,
    hasMixedAuth: authContext.has_mixed_auth,
    nowMs,
  });

  const breakdown: RollupWindowCostSummary = rollupRes.cost_breakdown ?? {
    window,
    by_model_auth: [],
    by_auth_channel: [],
    deprecated_models_in_use: [],
    rate_limit_429_count: 0,
    total_requests: 0,
    total_tokens: 0,
  };

  const notes: string[] = [
    "Shadow Cost (google_oauth) measures shared subscription quota pressure only and is strictly separated from Estimated GCP / API Spend.",
    "100% local readonly calculation; zero session hashes, project hashes, or local paths exposed.",
  ];
  if (breakdown.rate_limit_429_count > 0) {
    notes.push(
      `Detected ${breakdown.rate_limit_429_count} rate-limit (429) event(s). Run \`npx agycraft-mcp preflight\` to check live upstream status.json.`,
    );
  }
  if (breakdown.deprecated_models_in_use.length > 0) {
    const replacements = breakdown.deprecated_models_in_use
      .map((d) => `${d.model} -> ${d.replacement_model_id ?? "active model"}`)
      .join("; ");
    notes.push(`Deprecated/removed model(s) in window: ${replacements}.`);
  }

  return {
    generated_at: new Date(nowMs).toISOString(),
    window,
    data_source: rollupRes.time_series_meta.source,
    auth_groups: breakdown.by_auth_channel,
    by_model_auth: breakdown.by_model_auth,
    deprecated_models_in_use: breakdown.deprecated_models_in_use,
    rate_limit_429_count: breakdown.rate_limit_429_count,
    total_requests: breakdown.total_requests,
    total_tokens: breakdown.total_tokens,
    notes,
  };
}

export function formatDoctorCostReport(report: DoctorCostReport): string {
  const lines: string[] = [
    `agycraft-mcp doctor --cost (window: ${report.window}, source: ${report.data_source}, readonly)`,
    "================================================================",
  ];

  if (report.auth_groups.length === 0) {
    lines.push("No token usage recorded in this window.");
  } else {
    lines.push("Channel Cost Summary (strictly isolated by auth_mode):");
    for (const g of report.auth_groups) {
      const suffix = g.auth_mode === "google_oauth" ? "equiv" : "est.";
      lines.push(
        `  - ${g.label} [${g.auth_mode}]: ~$${g.estimated_total_usd.toFixed(4)} ${suffix} (${g.requests} reqs, ${g.total_tokens.toLocaleString()} tokens, saved ~$${g.estimated_cache_savings_usd.toFixed(4)})`,
      );
    }

    lines.push("");
    lines.push("Breakdown by Canonical Model x Auth Mode:");
    for (const row of report.by_model_auth) {
      const estTag =
        row.estimated_requests > 0
          ? ` [est_from_cli_log:${row.estimated_requests}]`
          : "";
      const depTag =
        row.lifecycle === "deprecated" || row.lifecycle === "removed"
          ? ` [${row.lifecycle.toUpperCase()} -> ${row.replacement_model_id ?? "migrate"}]`
          : "";
      lines.push(
        `  * ${row.model} (${row.auth_mode})${depTag}${estTag}: ${row.requests} reqs | ${row.total_tokens.toLocaleString()} tok | cache ${row.cache_hit_rate_pct}% | ~$${row.estimated_total_usd.toFixed(4)} (saved ~$${row.estimated_cache_savings_usd.toFixed(4)})`,
      );
    }
  }

  lines.push("");
  for (const note of report.notes) {
    lines.push(`Note: ${note}`);
  }

  if (report.auth_groups.length > 0) {
    const totalUsd = report.auth_groups.reduce((acc, g) => acc + g.estimated_total_usd, 0);
    const totalSaved = report.auth_groups.reduce(
      (acc, g) => acc + g.estimated_cache_savings_usd,
      0,
    );
    const weightedCachePct =
      report.total_requests > 0
        ? Math.round(
            (report.by_model_auth.reduce(
              (acc, r) => acc + r.cache_hit_rate_pct * r.requests,
              0,
            ) /
              report.total_requests) *
              10,
          ) / 10
        : 0;
    const topRow = [...report.by_model_auth].sort(
      (a, b) => b.estimated_total_usd - a.estimated_total_usd,
    )[0];

    lines.push("");
    lines.push(`╭─ agycraft-mcp Snapshot (${report.window}, 100% local) ─────────────────────`);
    lines.push(
      `│ Requests: ${report.total_requests.toLocaleString()} | Tokens: ${report.total_tokens.toLocaleString()} | 429s: ${report.rate_limit_429_count}`,
    );
    lines.push(
      `│ Est./Shadow Spend: ~$${totalUsd.toFixed(2)} | Cache Hit: ${weightedCachePct}% (saved ~$${totalSaved.toFixed(2)})`,
    );
    if (topRow) {
      lines.push(
        `│ Top Model: ${topRow.model} (${topRow.auth_mode}) ~$${topRow.estimated_total_usd.toFixed(2)}`,
      );
    }
    lines.push("│ Try it: npx -y agycraft-mcp@latest doctor --cost --window 24h");
    lines.push("╰───────────────────────────────────────────────────────────────");
  }

  lines.push("", GITHUB_STAR_HINT);
  return lines.join("\n");
}
