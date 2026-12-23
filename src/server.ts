import { access } from "node:fs/promises";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  getOrCreateLocalSalt,
  hashProjectPath,
  readUsageRecords,
  type UsageRecord,
} from "./collectors/agy-hook.js";
import { detectAuthContext } from "./collectors/auth-detector.js";
import { ChannelRegistry } from "./collectors/channel-registry.js";
import { readClaudeCodeRecords } from "./collectors/claude-code.js";
import { collectCliLogSignals } from "./collectors/cli-log.js";
import { readCodexRecords } from "./collectors/codex.js";
import { readGeminiOtelRecords } from "./collectors/gemini-otel.js";
import {
  analyzeTranscriptStructure,
  collectTranscriptUsageRecords,
  scanTranscriptActivity,
  type TranscriptActivityFallback,
  type TranscriptStructuralMeta,
} from "./collectors/transcript-meta.js";
import { findLatestTranscriptPath } from "./cli/hook-check.js";
import { analyzeTokenWindow, resolveDataMode } from "./analyzers/token-window.js";
import { analyzeAntipatterns } from "./analyzers/antipatterns.js";
import { diagnoseError } from "./analyzers/error-diagnoser.js";
import { computeResetCountdown } from "./analyzers/countdown.js";
import { runDoctor } from "./cli/doctor.js";
import { runMcpAudit } from "./cli/mcp-audit.js";
import { SnapshotClient } from "./remote/snapshot-client.js";
import { isReadonlyEnv, queryRollups } from "./storage/rollups.js";
import {
  localizeModelEntry,
  localizeSnapshotText,
  resolveLocale,
} from "./i18n.js";
import type { AuthContext, AuthMode } from "./types.js";
import { checkAgycraftUpdate, DOCS_BASE_URL, getPackageVersion } from "./paths.js";

export interface ServerDependencies {
  snapshotClient?: SnapshotClient;
  usageLogPath?: string;
  geminiOtelPath?: string;
  brainDir?: string;
  historyPath?: string | null;
  cliLogDir?: string | null;
  claudeDir?: string | null;
  codexDir?: string | null;
  saltPath?: string;
  rollupsDir?: string;
  readonly?: boolean;
  authContext?: AuthContext;
  defaultLang?: string;
}

async function resolveSaltForServer(deps: ServerDependencies): Promise<string> {
  if (isReadonlyEnv(deps.readonly)) {
    try {
      return await getOrCreateLocalSalt(deps.saltPath);
    } catch {
      return "readonly-ephemeral-salt";
    }
  }
  return getOrCreateLocalSalt(deps.saltPath);
}

async function resolveScopeProjectHash(
  scope: "global" | "project",
  workspaceDir: string | undefined,
  deps: ServerDependencies,
): Promise<string | undefined> {
  if (scope !== "project") {
    return undefined;
  }
  const targetDir =
    workspaceDir && workspaceDir.trim().length > 0
      ? workspaceDir.trim()
      : process.cwd();
  const salt = await resolveSaltForServer(deps);
  return hashProjectPath(targetDir, salt);
}

function filterRecordsByScopeAndAuth(
  records: UsageRecord[],
  scope: "global" | "project",
  projectHash: string | undefined,
  authMode: AuthMode | "all",
  registry?: ChannelRegistry,
): UsageRecord[] {
  return records.filter((r) => {
    if (authMode !== "all") {
      const recMode = r.auth_mode ?? "unknown";
      const matched = registry
        ? registry.matchesChannel(recMode, authMode)
        : recMode === authMode;
      if (!matched) {
        return false;
      }
    }
    if (scope === "project") {
      return Boolean(projectHash) && r.project_hash === projectHash;
    }
    return true;
  });
}

async function loadCombinedLocalRecords(
  deps: ServerDependencies,
  sinceMs?: number,
): Promise<UsageRecord[]> {
  const salt = await resolveSaltForServer(deps);
  const [agyRecords, otelRecords] = await Promise.all([
    readUsageRecords({ logPath: deps.usageLogPath, sinceMs, salt }),
    readGeminiOtelRecords({ otelPath: deps.geminiOtelPath, sinceMs, salt }),
  ]);
  return [...agyRecords, ...otelRecords];
}

function resolveMultiplatformCollectorDir(
  explicit: string | null | undefined,
  envKey: string,
  deps: ServerDependencies,
): string | null | undefined {
  if (explicit !== undefined) {
    return explicit;
  }
  const envVal = process.env[envKey]?.trim();
  if (envVal) {
    const lower = envVal.toLowerCase();
    if (lower === "none" || lower === "off" || lower === "false") {
      return null;
    }
    return envVal;
  }
  if (
    process.env.AGYCRAFT_CONFIG_DIR?.trim() ||
    deps.usageLogPath !== undefined ||
    deps.geminiOtelPath !== undefined ||
    deps.brainDir !== undefined
  ) {
    return null;
  }
  return undefined;
}

async function loadMergedUsageRecords(
  deps: ServerDependencies,
  options: {
    product: "agy" | "gemini-cli" | "claude-code" | "codex" | "all";
    activeAuthMode: AuthMode;
    hasMixedAuth?: boolean;
    sinceMs?: number;
    nowMs?: number;
  },
): Promise<{ records: UsageRecord[]; dataModeOverride?: "transcript_token_logs" }> {
  const salt = await resolveSaltForServer(deps);
  const effectiveClaudeDir = resolveMultiplatformCollectorDir(
    deps.claudeDir,
    "AGYCRAFT_CLAUDE_DIR",
    deps,
  );
  const effectiveCodexDir = resolveMultiplatformCollectorDir(
    deps.codexDir,
    "AGYCRAFT_CODEX_DIR",
    deps,
  );
  const needClaude = options.product === "all" || options.product === "claude-code";
  const needCodex = options.product === "all" || options.product === "codex";

  const [agyHookRecords, otelRecords, claudeRecords, codexRecords] = await Promise.all([
    readUsageRecords({ logPath: deps.usageLogPath, sinceMs: options.sinceMs, salt }),
    readGeminiOtelRecords({ otelPath: deps.geminiOtelPath, sinceMs: options.sinceMs, salt }),
    needClaude && effectiveClaudeDir !== null
      ? readClaudeCodeRecords({ claudeDir: effectiveClaudeDir, sinceMs: options.sinceMs, salt })
      : Promise.resolve([]),
    needCodex && effectiveCodexDir !== null
      ? readCodexRecords({ codexDir: effectiveCodexDir, sinceMs: options.sinceMs, salt })
      : Promise.resolve([]),
  ]);

  const agyOnlyHooks = agyHookRecords.filter((r) => r.product === "agy");
  const nonAgyHooks = agyHookRecords.filter((r) => r.product !== "agy");
  const agyHasTokens = agyOnlyHooks.some(
    (r) => r.input_tokens + (r.cache_read_tokens ?? 0) + r.output_tokens > 0,
  );

  if (options.product === "gemini-cli") {
    return { records: [...otelRecords, ...nonAgyHooks.filter((r) => r.product === "gemini-cli")] };
  }
  if (options.product === "claude-code") {
    return { records: [...claudeRecords, ...nonAgyHooks.filter((r) => r.product === "claude-code")] };
  }
  if (options.product === "codex") {
    return { records: [...codexRecords, ...nonAgyHooks.filter((r) => r.product === "codex")] };
  }

  const effectiveCliLogDir =
    deps.cliLogDir !== undefined
      ? deps.cliLogDir
      : deps.brainDir !== undefined && !process.env.AGYCRAFT_CLI_LOG_DIR
        ? null
        : undefined;

  let transcriptRecords: UsageRecord[] = [];
  let cliBackgroundRecords: UsageRecord[] = [];
  if (!agyHasTokens) {
    const cliLogs = await collectCliLogSignals({
      cliLogDir: effectiveCliLogDir,
      sinceMs: options.sinceMs,
      nowMs: options.nowMs,
      salt,
      fallbackAuthMode: options.activeAuthMode,
      hasMixedAuth: options.hasMixedAuth,
    });
    const collected = await collectTranscriptUsageRecords({
      brainDir: deps.brainDir,
      historyPath: deps.historyPath,
      salt,
      sinceMs: options.sinceMs,
      nowMs: options.nowMs,
      authMode: options.activeAuthMode,
      cliLogEvents: cliLogs.authEvents,
      hasMixedAuth: options.hasMixedAuth,
    });
    transcriptRecords = collected.records;
    cliBackgroundRecords = cliLogs.backgroundRecords;
  }

  const combinedAgy = [...transcriptRecords, ...cliBackgroundRecords];
  const agySide = agyHasTokens
    ? agyOnlyHooks
    : combinedAgy.length > 0
      ? combinedAgy
      : agyOnlyHooks;

  const usedTranscriptOnly =
    !agyHasTokens &&
    combinedAgy.length > 0 &&
    (options.product === "agy" || otelRecords.length === 0);

  if (options.product === "agy") {
    return {
      records: agySide,
      ...(usedTranscriptOnly ? { dataModeOverride: "transcript_token_logs" } : {}),
    };
  }

  return {
    records: [...agySide, ...nonAgyHooks, ...otelRecords, ...claudeRecords, ...codexRecords],
    ...(usedTranscriptOnly ? { dataModeOverride: "transcript_token_logs" } : {}),
  };
}

function buildActivitySummary(
  fallback: TranscriptActivityFallback,
  windowLabel: "5h" | "7d",
): string | undefined {
  const stats = windowLabel === "5h" ? fallback.window_5h : fallback.window_7d;
  if (stats.session_count === 0 && stats.turn_count === 0) {
    return undefined;
  }
  const resetPart = fallback.window_5h.estimated_5h_reset_local
    ? `; estimated 5h rolling reset at ${fallback.window_5h.estimated_5h_reset_local}`
    : "";
  return `${stats.session_count} active AGY session(s) (${stats.turn_count.toLocaleString()} turns) in last ${windowLabel} window${resetPart} (exact token counts require running agycraft-mcp setup).`;
}

function buildPollingWasteSummary(meta: TranscriptStructuralMeta | null) {
  if (!meta || (!meta.polling_loop_detected && (meta.polling_wasted_tokens ?? 0) === 0)) {
    return undefined;
  }
  return {
    polling_loop_detected: meta.polling_loop_detected ?? false,
    polling_sequence_count: meta.polling_sequence_count ?? 0,
    polling_streak_max: meta.polling_streak_max ?? 0,
    polling_wasted_tokens: meta.polling_wasted_tokens ?? 0,
    polling_waste_pct: meta.polling_waste_pct ?? 0,
    polling_peak_context_tokens: meta.polling_peak_context_tokens ?? 0,
    polling_tools: meta.polling_tools ?? [],
  };
}

function toToolErrorResult(toolName: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            error: true,
            tool: toolName,
            message,
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

export function createAgycraftServer(deps: ServerDependencies = {}): McpServer {
  const client = deps.snapshotClient ?? new SnapshotClient();

  const server = new McpServer({
    name: "agycraft-mcp",
    version: getPackageVersion(),
  });

  // 1. analyze_token_usage
  server.registerTool(
    "analyze_token_usage",
    {
      description:
        "Measure local token consumption, KV cache hit rate, shadow USD cost, session-kind attribution (parent, user_subagent, agy_monitor_sonar, agy_monitor_flash_lite, agy_checkpoint), and optional time-series rollups across AGY, Claude Code, Codex CLI, and Gemini CLI. Use this tool when you need raw usage metrics or time-series breakdowns; use `get_saving_recommendations` instead when you want optimization advice or runaway loop detection. 100% local numeric metadata only.",
      inputSchema: {
        window: z
          .enum(["5h", "24h", "7d", "30d", "all"])
          .default("5h")
          .describe("Time window to aggregate ('5h' for rolling quota window, '24h', '7d', '30d', or 'all')."),
        granularity: z
          .enum(["summary", "hourly", "daily", "weekly", "monthly"])
          .default("summary")
          .describe("Output aggregation level: 'summary' for totals/breakdowns, or 'hourly'/'daily'/'weekly'/'monthly' for time-series buckets."),
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone for time-series bucketing (default: UTC)."),
        max_buckets: z
          .number()
          .int()
          .min(1)
          .max(90)
          .default(31)
          .describe("Maximum number of time-series buckets to return (1..90, default: 31)."),
        product: z
          .enum(["agy", "gemini-cli", "claude-code", "codex", "all"])
          .default("all")
          .describe("Filter usage records by AI coding client ('agy', 'gemini-cli', 'claude-code', 'codex', or 'all')."),
        scope: z
          .enum(["global", "project"])
          .default("global")
          .describe("Filter scope: 'global' across all workspaces or 'project' scoped to workspace_dir."),
        workspace_dir: z
          .string()
          .optional()
          .describe(
            "Workspace directory for project-scoped filtering (defaults to process.cwd() when scope='project'; hashed locally and never returned).",
          ),
        auth_mode: z
          .string()
          .default("all")
          .describe("Optional auth channel filter ('all', 'google_oauth', 'gcp_vertex_adc', 'gcp_adc', 'gemini_api_key', 'vertex_express_key', 'unknown', or any registered channel_id)."),
        lang: z
          .enum(["en", "zh", "auto"])
          .default("auto")
          .describe("Output language ('en', 'zh', or 'auto' from AGYCRAFT_LANG / system locale)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ window, granularity, timezone, max_buckets, product, scope, workspace_dir, auth_mode, lang }) => {
      try {
      const locale = resolveLocale(lang, process.env);
      const effectiveLocale = lang === "auto" && deps.defaultLang ? resolveLocale(deps.defaultLang, process.env) : locale;
      const [modelsSnap, channelsSnap, projectHash] = await Promise.all([
        client.get("models"),
        client.get("channels"),
        resolveScopeProjectHash(scope, workspace_dir, deps),
      ]);
      const registry = ChannelRegistry.fromSnapshot(channelsSnap.data);
      const authContext = deps.authContext
        ? deps.authContext
        : await detectAuthContext({ cliLogDir: deps.cliLogDir, registry });

      if (granularity !== "summary") {
        const salt = await resolveSaltForServer(deps);
        const rollupRes = await queryRollups({
          rollupsDir: deps.rollupsDir,
          usageLogPath: deps.usageLogPath,
          geminiOtelPath: deps.geminiOtelPath,
          brainDir: deps.brainDir,
          historyPath: deps.historyPath,
          claudeDir: deps.claudeDir,
          codexDir: deps.codexDir,
          saltPath: deps.saltPath,
          salt,
          models: modelsSnap.data.models,
          normalizationRules: modelsSnap.data.normalization_rules,
          window,
          granularity,
          product,
          scope,
          projectHash,
          authMode: auth_mode,
          timezone,
          maxBuckets: max_buckets,
          readonly: deps.readonly,
          transcriptAuthMode: authContext.active_auth_mode,
          cliLogDir: deps.cliLogDir,
          hasMixedAuth: authContext.has_mixed_auth,
        });

        const tot = rollupRes.summary_totals;
        const isSpecificAuthEmpty = auth_mode !== "all" && tot.requests === 0;
        const dataMode = resolveDataMode(tot.requests, tot.total_tokens);
        const usageNote = isSpecificAuthEmpty
          ? `No usage records matched auth_mode="${auth_mode}" in the ${window} window (active local auth mode is "${authContext.active_auth_mode}").`
          : dataMode === "hook_events_without_tokens"
            ? `Local hook events (${tot.requests} record(s)) were recorded without token or model fields. Refer to the official AGY/CLI quota UI for authoritative remaining %, or enable Gemini CLI OTel for exact local token counts.`
            : undefined;

        const latestTranscriptPath = await findLatestTranscriptPath(deps.brainDir);
        const latestTranscriptMeta = latestTranscriptPath
          ? await analyzeTranscriptStructure(latestTranscriptPath)
          : null;
        const pollingWasteSummary = buildPollingWasteSummary(latestTranscriptMeta);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  window,
                  granularity,
                  product_filter: product,
                  scope,
                  ...(scope === "project" && projectHash
                    ? {
                        project_hash: projectHash,
                        unattributed_sessions_excluded: tot.unattributed_sessions_excluded,
                      }
                    : {}),
                  auth_mode_filter: auth_mode,
                  data_mode: dataMode,
                  ...(usageNote ? { usage_note: usageNote } : {}),
                  record_count: tot.requests,
                  session_count: isSpecificAuthEmpty ? 0 : tot.session_count,
                  total_uncached_input_tokens: tot.uncached_input_tokens,
                  total_cache_read_tokens: tot.cache_read_tokens,
                  total_input_tokens: tot.input_tokens,
                  total_output_tokens: tot.output_tokens,
                  total_tokens: tot.total_tokens,
                  cache_hit_rate_pct: tot.cache_hit_rate_pct,
                  error_count: tot.error_count,
                  rate_limit_429_count: tot.rate_limit_429_count,
                  below_kv_cache_threshold_requests: tot.below_kv_cache_threshold_requests,
                  estimated_total_usd: tot.estimated_total_usd,
                  estimated_cache_savings_usd: tot.estimated_cache_savings_usd,
                  headline:
                    effectiveLocale === "zh"
                      ? `${window} 累计 ${(tot.total_tokens / 1_000_000).toFixed(1)}M tokens | KV 缓存命中 ${tot.cache_hit_rate_pct}%（省下 ~$${tot.estimated_cache_savings_usd.toFixed(2)}）`
                      : `${window}: ${(tot.total_tokens / 1_000_000).toFixed(1)}M tokens | ${tot.cache_hit_rate_pct}% KV cache saved ~$${tot.estimated_cache_savings_usd.toFixed(2)}`,
                  localization_hint:
                    "Present these metrics and headline in the user's active conversation language.",
                  ...(pollingWasteSummary
                    ? { polling_waste_summary: pollingWasteSummary }
                    : {}),
                  time_series: rollupRes.time_series,
                  time_series_meta: rollupRes.time_series_meta,
                  models_snapshot_source: modelsSnap.source,
                  locale: effectiveLocale,
                  privacy_note:
                    effectiveLocale === "zh"
                      ? "100% 本地数值聚合；零用户数据上传。"
                      : "100% local numeric aggregation; zero user data uploaded.",
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const merged = await loadMergedUsageRecords(deps, {
        product,
        activeAuthMode: authContext.active_auth_mode,
        hasMixedAuth: authContext.has_mixed_auth,
      });

      const analysis = analyzeTokenWindow(merged.records, {
        window,
        product,
        models: modelsSnap.data.models,
        normalizationRules: modelsSnap.data.normalization_rules,
        scope,
        projectHash,
        authMode: auth_mode,
        activeAuthMode: authContext.active_auth_mode,
        dataModeOverride: merged.dataModeOverride,
      });

      const isSpecificAuthEmpty = auth_mode !== "all" && analysis.record_count === 0;
      const transcriptFallback =
        !isSpecificAuthEmpty && analysis.record_count === 0 && scope === "global"
          ? await scanTranscriptActivity({ brainDir: deps.brainDir })
          : undefined;

      const summaryWindow = window === "5h" ? "5h" : "7d";
      const activitySummary = transcriptFallback
        ? buildActivitySummary(transcriptFallback, summaryWindow)
        : undefined;
      const effectiveSessionCount = isSpecificAuthEmpty
        ? 0
        : analysis.record_count > 0
          ? analysis.session_count
          : summaryWindow === "5h"
            ? (transcriptFallback?.window_5h.session_count ?? 0)
            : (transcriptFallback?.window_7d.session_count ?? 0);

      const finalAnalysis = isSpecificAuthEmpty
        ? {
            ...analysis,
            usage_note: `No usage records matched auth_mode="${auth_mode}" in the ${window} window (active local auth mode is "${authContext.active_auth_mode}").`,
          }
        : analysis;

      const latestTranscriptPath = await findLatestTranscriptPath(deps.brainDir);
      const latestTranscriptMeta = latestTranscriptPath
        ? await analyzeTranscriptStructure(latestTranscriptPath)
        : null;
      const pollingWasteSummary = buildPollingWasteSummary(latestTranscriptMeta);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...(activitySummary ? { activity_summary: activitySummary } : {}),
                ...finalAnalysis,
                session_count: effectiveSessionCount,
                ...(pollingWasteSummary
                  ? { polling_waste_summary: pollingWasteSummary }
                  : {}),
                ...(transcriptFallback
                  ? { transcript_activity_fallback: transcriptFallback }
                  : {}),
                models_snapshot_source: modelsSnap.source,
                locale: effectiveLocale,
                privacy_note:
                  effectiveLocale === "zh"
                    ? "100% 本地数值聚合；零用户数据上传。"
                    : "100% local numeric aggregation; zero user data uploaded.",
              },
              null,
              2,
            ),
          },
        ],
      };
      } catch (error) {
        return toToolErrorResult("analyze_token_usage", error);
      }
    },
  );

  // 2. get_saving_recommendations
  server.registerTool(
    "get_saving_recommendations",
    {
      description:
        "Generate actionable quota-saving prescriptions and behavior summaries from local historical metrics and optional structural transcript metadata. Focuses on diagnosing quota-burning antipatterns (long-session snowball, heavy model mismatch, Thinking downgrade opportunity, KV cache inefficiency, peak burst 429s, autonomous failure loops, subagent model/context bloat, and Sonar background spend spikes) with concrete cost-reduction advice and estimated savings. Boundary: unlike analyze_token_usage (which returns raw/aggregated token counts and time-series rollups), this tool focuses on prescriptive diagnostics and savings attribution. Returns healthy, recommendations, behavior_summary, executive_summary, locale, and transcript_structure.",
      inputSchema: {
        window: z
          .enum(["24h", "7d"])
          .default("24h")
          .describe("Lookback time window for antipattern analysis ('24h' or '7d', default: '24h')."),
        scope: z
          .enum(["global", "project"])
          .default("global")
          .describe("Aggregation scope: 'global' across all local workspaces or 'project' filtered to workspace_dir (default: 'global')."),
        transcript_path: z
          .string()
          .optional()
          .describe("Optional local transcript.jsonl path for structural step/loop counting only (auto-discovers latest AGY transcript if omitted; never reads prompt/content)."),
        loopThreshold: z
          .number()
          .int()
          .positive()
          .default(4)
          .describe("Consecutive tool-failure streak threshold for autonomous infinite-loop detection (positive integer, default: 4)."),
        workspace_dir: z
          .string()
          .optional()
          .describe("Optional workspace directory path for .geminiignore check and project-scoped filtering (defaults to process.cwd() when scope='project'; hashed locally and never returned)."),
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone for peak_hours bucketing, e.g. 'Asia/Shanghai' or 'America/Los_Angeles' (default: UTC)."),
        auth_mode: z
          .string()
          .default("auto")
          .describe("Optional auth channel filter ('auto' uses detected active channel, 'all', 'google_oauth', 'gcp_vertex_adc', 'gcp_adc', 'gemini_api_key', 'vertex_express_key', or any registered channel_id; default: 'auto')."),
        lang: z
          .enum(["en", "zh", "auto"])
          .default("auto")
          .describe("Output language ('en', 'zh', or 'auto' from AGYCRAFT_LANG / system locale; default: 'auto')."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ window, scope, transcript_path, loopThreshold, workspace_dir, timezone, auth_mode, lang }) => {
      try {
      const effectiveLocale =
        lang === "auto" && deps.defaultLang
          ? resolveLocale(deps.defaultLang, process.env)
          : resolveLocale(lang, process.env);
      const resolvedTranscriptPath =
        transcript_path ?? (await findLatestTranscriptPath(deps.brainDir));
      const [modelsSnap, channelsSnap, projectHash, transcriptMeta, hasGeminiIgnore] =
        await Promise.all([
          client.get("models"),
          client.get("channels"),
          resolveScopeProjectHash(scope, workspace_dir, deps),
          resolvedTranscriptPath
            ? analyzeTranscriptStructure(resolvedTranscriptPath, loopThreshold)
            : Promise.resolve(null),
          workspace_dir
            ? access(join(workspace_dir, ".geminiignore"))
                .then(() => true)
                .catch(() => false)
            : Promise.resolve(undefined),
        ]);
      const registry = ChannelRegistry.fromSnapshot(channelsSnap.data);
      const authContext = deps.authContext
        ? deps.authContext
        : await detectAuthContext({ cliLogDir: deps.cliLogDir, registry });

      const merged = await loadMergedUsageRecords(deps, {
        product: "all",
        activeAuthMode: authContext.active_auth_mode,
        hasMixedAuth: authContext.has_mixed_auth,
      });

      const salt = await resolveSaltForServer(deps);
      const rollupHourly = await queryRollups({
        rollupsDir: deps.rollupsDir,
        usageLogPath: deps.usageLogPath,
        geminiOtelPath: deps.geminiOtelPath,
        brainDir: deps.brainDir,
        historyPath: deps.historyPath,
        cliLogDir: deps.cliLogDir,
        claudeDir: deps.claudeDir,
        codexDir: deps.codexDir,
        hasMixedAuth: authContext.has_mixed_auth,
        saltPath: deps.saltPath,
        salt,
        models: modelsSnap.data.models,
        normalizationRules: modelsSnap.data.normalization_rules,
        window,
        granularity: "hourly",
        product: "all",
        scope,
        projectHash,
        timezone,
        maxBuckets: 90,
        readonly: deps.readonly,
        transcriptAuthMode: authContext.active_auth_mode,
      }).catch(() => null);

      const report = analyzeAntipatterns(merged.records, {
        window,
        scope,
        projectHash,
        transcriptMeta,
        hasGeminiIgnore,
        hourlyBuckets: rollupHourly?.time_series,
        models: modelsSnap.data.models,
        timezone,
        authContext: {
          active_auth_mode: authContext.active_auth_mode,
          has_mixed_auth: authContext.has_mixed_auth,
        },
        authMode: auth_mode,
        channels: registry,
        locale: effectiveLocale,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...report,
                locale: effectiveLocale,
                transcript_structure: transcriptMeta,
                more_tips_url: `${DOCS_BASE_URL}/quotas`,
              },
              null,
              2,
            ),
          },
        ],
      };
      } catch (error) {
        return toToolErrorResult("get_saving_recommendations", error);
      }
    },
  );

  // 3. diagnose_error
  server.registerTool(
    "diagnose_error",
    {
      description:
        "Diagnose Antigravity (AGY), Gemini CLI, Vertex AI, and LLM API errors across 5 fault domains (quota/429, auth/403, capacity/503-504, MCP transport, network/SSL) plus Structured Output & Function Calling protocol issues. Cross-references local usage & upstream status to return root cause, copyable fix commands, verification steps, don't-dos, and a ModelCraft Deep Link. Use only for LLM/API/MCP/GCP runtime errors (not general application syntax or unit-test failures).",
      inputSchema: {
        error_text: z
          .string()
          .min(1)
          .describe("Raw error message, HTTP status/stack trace, or JSON error payload (e.g. '429 RESOURCE_EXHAUSTED' or 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')."),
        product: z
          .enum(["agy", "cli", "api", "web"])
          .optional()
          .describe("Optional client surface where the error occurred ('agy' for Antigravity, 'cli' for Gemini CLI, 'api' for direct SDK/REST, 'web' for console)."),
        doctor_summary: z
          .string()
          .optional()
          .describe("Optional JSON or text summary from `agycraft-mcp doctor` to enrich local environment attribution."),
        auth_mode: z
          .string()
          .default("auto")
          .describe("Optional auth channel hint ('auto' to infer from local environment, or explicit 'google_oauth', 'gcp_vertex_adc', 'gcp_adc', 'gemini_api_key', 'vertex_express_key', or any registered channel_id)."),
        lang: z
          .enum(["en", "zh", "auto"])
          .default("auto")
          .describe("Output language ('en', 'zh', or 'auto' from AGYCRAFT_LANG / system locale)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ error_text, product, auth_mode, lang }) => {
      try {
      const effectiveLocale =
        lang === "auto" && deps.defaultLang
          ? resolveLocale(deps.defaultLang, process.env)
          : resolveLocale(lang, process.env);
      const [records, statusSnap, diagnosisSnap, channelsSnap] = await Promise.all([
        loadCombinedLocalRecords(deps),
        client.get("status"),
        client.get("diagnosis"),
        client.get("channels"),
      ]);
      const registry = ChannelRegistry.fromSnapshot(channelsSnap.data);
      const [authContext, cliSignals] = await Promise.all([
        deps.authContext
          ? Promise.resolve(deps.authContext)
          : detectAuthContext({ registry }),
        deps.cliLogDir !== null
          ? collectCliLogSignals({ cliLogDir: deps.cliLogDir, registry }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const latestCliEvent =
        cliSignals && cliSignals.authEvents.length > 0
          ? cliSignals.authEvents[cliSignals.authEvents.length - 1]
          : undefined;
      const cliChannel =
        latestCliEvent && Date.now() - latestCliEvent.tsMs <= 12 * 3600_000
          ? (latestCliEvent.channelId ?? latestCliEvent.authMode)
          : undefined;

      const result = diagnoseError({
        errorText: error_text,
        product,
        localRecords: records,
        statusSnapshot: statusSnap.data,
        diagnosisEntries: diagnosisSnap.data.entries,
        authMode: auth_mode,
        authContext,
        cliChannel,
        channels: registry,
        locale: effectiveLocale,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...result,
                locale: effectiveLocale,
                data_sources: {
                  status: statusSnap.source,
                  diagnosis: diagnosisSnap.source,
                },
              },
              null,
              2,
            ),
          },
        ],
      };
      } catch (error) {
        return toToolErrorResult("diagnose_error", error);
      }
    },
  );

  // 4. lookup_model_guide
  server.registerTool(
    "lookup_model_guide",
    {
      description:
        "Look up curated Gemini, Antigravity, and Anthropic model profiles, check deprecation/sunset status and shared-bucket cost tiers, and get Orchestrator + Worker model pairings for a task. Returns matching `models[]` (specs, `best_for`, `lifecycle`, `quota_profile`), `orchestrator_recipes`, `deprecation_warnings`, and optional `chronicle` release history. Note: `model_id` takes precedence over `task`; omit both to list all models for the selected `provider`. Use `get_ecosystem_status` instead for live upstream outages or quota reset countdowns, and `analyze_token_usage` for actual local spend.",
      inputSchema: {
        task: z
          .string()
          .optional()
          .describe(
            "Task intent used to rank top 3 active models when `model_id` is omitted (e.g. 'architecture', 'planning', 'multi-file refactor', 'fast edit', 'batch'). Ignored if `model_id` is provided.",
          ),
        model_id: z
          .string()
          .optional()
          .describe(
            "Exact or partial model id, api_model_id, alias, or codename to look up (e.g. 'neon', 'hydrogen', 'argon', 'gemini-3.8-flash'). Takes precedence over `task`.",
          ),
        provider: z
          .enum(["google", "antigravity", "anthropic", "all"])
          .default("all")
          .describe(
            "Filter results by provider or product availability: 'google', 'antigravity', 'anthropic', or 'all' (default).",
          ),
        include_history: z
          .boolean()
          .default(false)
          .describe(
            "When true, attach official model release and deprecation `chronicle` entries (default: false).",
          ),
        lang: z
          .enum(["en", "zh", "auto"])
          .default("auto")
          .describe("Output language: 'en', 'zh', or 'auto' (default, resolves from AGYCRAFT_LANG / system locale)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ task, model_id, provider, include_history, lang }) => {
      try {
      const effectiveLocale =
        lang === "auto" && deps.defaultLang
          ? resolveLocale(deps.defaultLang, process.env)
          : resolveLocale(lang, process.env);
      const [modelsSnap, chronicleSnap] = await Promise.all([
        client.get("models"),
        include_history ? client.get("chronicle") : Promise.resolve(null),
      ]);

      let models = modelsSnap.data.models;
      if (provider === "antigravity") {
        models = models.filter(
          (m) =>
            m.provider === "antigravity" ||
            Boolean(m.availability?.products?.includes("agy")),
        );
      } else if (provider !== "all") {
        models = models.filter((m) => m.provider === provider);
      }

      let matched = models;
      if (model_id) {
        const needle = model_id.toLowerCase();
        matched = models.filter(
          (m) =>
            m.id.toLowerCase().includes(needle) ||
            m.api_model_id.toLowerCase().includes(needle) ||
            m.display_name.toLowerCase().includes(needle) ||
            Boolean(m.aliases?.some((a) => a.toLowerCase().includes(needle))) ||
            (m.codename && m.codename.toLowerCase().includes(needle)),
        );
      } else if (task) {
        const needle = task.toLowerCase();
        const scored = models
          .filter((m) => m.lifecycle !== "deprecated" && m.lifecycle !== "removed")
          .map((m) => {
            let score = 0;
            if (m.best_for.some((b) => b.toLowerCase().includes(needle) || needle.includes(b.toLowerCase()))) {
              score += 3;
            }
            if (m.summary.toLowerCase().includes(needle)) {
              score += 2;
            }
            if (needle.includes("plan") || needle.includes("architect") || needle.includes("debug")) {
              if (m.specs.reasoning_tier === "flagship" || m.id.includes("neon")) score += 4;
            }
            if (needle.includes("fast") || needle.includes("cheap") || needle.includes("edit") || needle.includes("test") || needle.includes("refactor")) {
              if (m.quota_profile.shared_bucket_cost_tier === "low" || m.id.includes("hydrogen") || m.id.includes("flash")) score += 4;
            }
            if (needle.includes("batch") || needle.includes("bulk") || needle.includes("high-volume")) {
              if (m.id.includes("flash-lite") || m.id.includes("flash")) score += 4;
            }
            return { model: m, score };
          })
          .sort((a, b) => b.score - a.score);
        matched = scored.slice(0, 3).map((s) => s.model);
      } else if (!include_history) {
        matched = models.filter(
          (m) => m.lifecycle !== "deprecated" && m.lifecycle !== "removed",
        );
      }

      const history =
        include_history && chronicleSnap
          ? chronicleSnap.data.entries.filter((e) => {
              if (!model_id) return true;
              const needle = model_id.toLowerCase();
              return (
                e.entity_ids.some((id) => id.toLowerCase().includes(needle)) ||
                e.title.toLowerCase().includes(needle)
              );
            })
          : undefined;

      const deprecationWarnings = matched
        .filter((m) => m.lifecycle === "deprecated" || m.lifecycle === "removed")
        .map((m) => ({
          model: m.id,
          lifecycle: m.lifecycle,
          deprecated_date: m.deprecated_date,
          replacement_model_id: m.replacement_model_id,
        }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                models: matched.map((m) => localizeModelEntry(m, effectiveLocale)),
                orchestrator_recipes: localizeSnapshotText(
                  modelsSnap.data.orchestrator_recipes,
                  effectiveLocale,
                ),
                deprecation_warnings: deprecationWarnings,
                chronicle_history: history?.map((h) => localizeSnapshotText(h, effectiveLocale)),
                locale: effectiveLocale,
                guide_url: `${DOCS_BASE_URL}/models`,
                official_source_urls: [
                  ...new Set(matched.flatMap((m) => m.official_source_urls ?? [])),
                ],
                snapshot_source: modelsSnap.source,
              },
              null,
              2,
            ),
          },
        ],
      };
      } catch (error) {
        return toToolErrorResult("lookup_model_guide", error);
      }
    },
  );

  // 5. get_ecosystem_status
  server.registerTool(
    "get_ecosystem_status",
    {
      description:
        "Query upstream Google / Antigravity (AGY) / Gemini service health, recent official release updates, quota reset rules, current agycraft-mcp CLI version, local PT midnight + 5h/7d rolling reset countdowns, and active local auth channel overview. Boundary: does NOT compute detailed token consumption breakdowns (use analyze_token_usage) and does NOT diagnose specific error strings (use diagnose_error). Returns overall_status, surfaces, active_incidents, current_version, update_notice (if an update is available), latest_versions, auth_context, countdown, quota_rules, plans, recent_updates, data_mode, and session_count.",
      inputSchema: {
        plan: z
          .enum(["free", "pro", "ultra"])
          .optional()
          .describe("Optional subscription tier filter for returned quota rules and plan limits ('free', 'pro', or 'ultra'; returns all plans if omitted)."),
        product: z
          .enum(["agy", "cli", "api", "web"])
          .optional()
          .describe("Optional product filter for recent official updates ('agy', 'cli', 'api', or 'web'; returns all products if omitted)."),
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone for local reset countdown formatting, e.g. 'Asia/Shanghai' or 'America/Los_Angeles' (default: UTC)."),
        scope: z
          .enum(["global", "project"])
          .default("global")
          .describe("Local session/countdown scope: 'global' across all workspaces or 'project' filtered to workspace_dir (default: 'global')."),
        workspace_dir: z
          .string()
          .optional()
          .describe(
            "Workspace directory for project-scoped countdown filtering (defaults to process.cwd() when scope='project'; hashed locally and never returned).",
          ),
        auth_mode: z
          .string()
          .default("all")
          .describe("Optional auth channel filter for local session/countdown calculation ('all', 'google_oauth', 'gcp_vertex_adc', 'gcp_adc', 'gemini_api_key', 'vertex_express_key', 'unknown', or any registered channel_id; default: 'all')."),
        lang: z
          .enum(["en", "zh", "auto"])
          .default("auto")
          .describe("Output language ('en', 'zh', or 'auto' from AGYCRAFT_LANG / system locale; default: 'auto')."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ plan, product, timezone, scope, workspace_dir, auth_mode, lang }) => {
      try {
      const effectiveLocale =
        lang === "auto" && deps.defaultLang
          ? resolveLocale(deps.defaultLang, process.env)
          : resolveLocale(lang, process.env);
      const nowMs = Date.now();
      const since7d = nowMs - 7 * 86400 * 1000;
      const [statusSnap, quotasSnap, updatesSnap, channelsSnap, projectHash] =
        await Promise.all([
          client.get("status"),
          client.get("quotas"),
          client.get("updates"),
          client.get("channels"),
          resolveScopeProjectHash(scope, workspace_dir, deps),
        ]);
      const registry = ChannelRegistry.fromSnapshot(channelsSnap.data);
      const authContext = deps.authContext
        ? deps.authContext
        : await detectAuthContext({ cliLogDir: deps.cliLogDir, registry });

      const merged = await loadMergedUsageRecords(deps, {
        product: "all",
        activeAuthMode: authContext.active_auth_mode,
        hasMixedAuth: authContext.has_mixed_auth,
        sinceMs: since7d,
        nowMs,
      });

      const effectiveBase = filterRecordsByScopeAndAuth(
        merged.records,
        "global",
        undefined,
        auth_mode,
        registry,
      );
      const effectiveRecords = filterRecordsByScopeAndAuth(
        merged.records,
        scope,
        projectHash,
        auth_mode,
        registry,
      );
      const effectiveTotalTokens7d = effectiveRecords.reduce(
        (sum, r) => sum + r.input_tokens + (r.cache_read_tokens ?? 0) + r.output_tokens,
        0,
      );
      const usingTranscriptTokenLogs = merged.dataModeOverride === "transcript_token_logs";
      const unattributedExcluded = new Set(
        effectiveBase
          .filter((r) => !r.project_hash)
          .map((r) => r.session_hash || "default-session"),
      ).size;

      const fiveHoursAgo = nowMs - 5 * 3600 * 1000;
      const in5h = effectiveRecords
        .map((r) => Date.parse(r.ts))
        .filter((t) => !Number.isNaN(t) && t >= fiveHoursAgo);
      const in7d = effectiveRecords
        .map((r) => Date.parse(r.ts))
        .filter((t) => !Number.isNaN(t));

      const isSpecificAuthEmpty = auth_mode !== "all" && effectiveRecords.length === 0;
      const transcriptFallback =
        !isSpecificAuthEmpty && effectiveRecords.length === 0 && scope === "global"
          ? await scanTranscriptActivity({
              brainDir: deps.brainDir,
              nowMs,
              timezone,
            })
          : undefined;

      const countdown = computeResetCountdown({
        now: new Date(nowMs),
        timezone,
        oldestEventIn5hMs:
          in5h.length > 0
            ? Math.min(...in5h)
            : transcriptFallback?.earliest_turn_5h_ms ?? null,
        oldestEventIn7dMs:
          in7d.length > 0
            ? Math.min(...in7d)
            : transcriptFallback?.earliest_turn_7d_ms ?? null,
      });

      const filteredPlans = plan
        ? quotasSnap.data.plans.filter(
            (p) =>
              p.id.toLowerCase().includes(plan) ||
              p.name.toLowerCase().includes(plan),
          )
        : quotasSnap.data.plans;

      const filteredUpdates = product
        ? updatesSnap.data.items.filter(
            (u) => u.product === product || u.product === "all",
          )
        : updatesSnap.data.items;

      const statusActivitySummary = transcriptFallback
        ? buildActivitySummary(transcriptFallback, "5h")
        : undefined;

      const statusDataMode = resolveDataMode(
        effectiveRecords.length,
        effectiveTotalTokens7d,
        usingTranscriptTokenLogs ? "transcript_token_logs" : undefined,
      );
      const statusUsageNote = isSpecificAuthEmpty
        ? `No usage records matched auth_mode="${auth_mode}" in the 7d window (active local auth mode is "${authContext.active_auth_mode}").`
        : statusDataMode === "hook_events_without_tokens"
          ? `Local hook events (${effectiveRecords.length} record(s)) were recorded without token or model fields. Refer to the official AGY/CLI quota UI for authoritative remaining %, or enable Gemini CLI OTel for exact local token counts.`
          : undefined;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...(statusActivitySummary
                  ? { activity_summary: statusActivitySummary }
                  : {}),
                scope,
                ...(scope === "project" && projectHash
                  ? {
                      project_hash: projectHash,
                      unattributed_sessions_excluded: unattributedExcluded,
                    }
                  : {}),
                auth_mode_filter: auth_mode,
                auth_context: authContext,
                data_mode: statusDataMode,
                ...(statusUsageNote ? { usage_note: statusUsageNote } : {}),
                session_count: isSpecificAuthEmpty
                  ? 0
                  : effectiveRecords.length > 0
                    ? new Set(effectiveRecords.map((r) => r.session_hash)).size
                    : (transcriptFallback?.window_5h.session_count ?? 0),
                overall_status: statusSnap.data.overall_status,
                surfaces: localizeSnapshotText(statusSnap.data.surfaces, effectiveLocale),
                active_incidents: localizeSnapshotText(
                  statusSnap.data.active_incidents,
                  effectiveLocale,
                ),
                current_version: getPackageVersion(),
                ...(checkAgycraftUpdate(statusSnap.data.latest_versions)
                  ? { update_notice: checkAgycraftUpdate(statusSnap.data.latest_versions) }
                  : {}),
                latest_versions: statusSnap.data.latest_versions,
                countdown,
                ...(transcriptFallback
                  ? { transcript_activity_fallback: transcriptFallback }
                  : {}),
                quota_rules: localizeSnapshotText(
                  {
                    reset_rules: quotasSnap.data.reset_rules,
                    ...(typeof quotasSnap.data.reset_rules_notes_zh === "string"
                      ? { reset_rules_notes_zh: quotasSnap.data.reset_rules_notes_zh }
                      : {}),
                  },
                  effectiveLocale,
                ).reset_rules,
                plans: filteredPlans.map((p) => localizeSnapshotText(p, effectiveLocale)),
                recent_updates: filteredUpdates
                  .slice(0, 8)
                  .map((u) => localizeSnapshotText(u, effectiveLocale)),
                locale: effectiveLocale,
                dashboard_url: DOCS_BASE_URL,
                official_source_urls: quotasSnap.data.official_source_urls ?? [],
                snapshot_sources: {
                  status: statusSnap.source,
                  quotas: quotasSnap.source,
                  updates: updatesSnap.source,
                },
              },
              null,
              2,
            ),
          },
        ],
      };
      } catch (error) {
        return toToolErrorResult("get_ecosystem_status", error);
      }
    },
  );

  // 6. audit_environment
  server.registerTool(
    "audit_environment",
    {
      description:
        "Run a 100% local, read-only static audit of MCP server configurations (AGY, Claude Code, Codex, Cursor), per-turn lazy manifest vs full-schema token overhead, dead local entrypoints, global/project shadow duplicates, stale schema caches, AGY usage hook / Gemini CLI OTel telemetry health, and workspace rules/skills hygiene — without spawning MCP subprocesses or reading secrets. Returns `status`, `summary`, `mcp_summary`, `rules_hygiene`, `telemetry_health`, `mcp_checks`, `doctor_issues`, and `recommendations` (plus full server/cache arrays when `include_details` is true). Use this tool for static config and schema hygiene auditing; use `get_saving_recommendations` instead for runtime session log, token snowball, or polling loop diagnostics.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe(
            "Workspace root directory to scan for project MCP configs (.mcp.json, .agent/plugins/, .cursor/mcp.json), rules, and skills (defaults to current working directory).",
          ),
        lang: z
          .enum(["en", "zh"])
          .optional()
          .describe("Response language ('en' or 'zh'). Auto-detected from AGYCRAFT_LANG / system locale when omitted."),
        include_details: z
          .boolean()
          .optional()
          .describe(
            "When true, include `global_servers`, `project_servers`, and `stale_caches` arrays plus all passing `doctor_issues`. Defaults to false for a compact summary.",
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ cwd, lang, include_details = false }) => {
      try {
      const effectiveLocale = resolveLocale(lang);
      const targetCwd = cwd ?? process.cwd();
      const [doctorReport, mcpReport] = await Promise.all([
        runDoctor({
          cwd: targetCwd,
          lang: effectiveLocale,
          skipBinaryChecks: true,
          usageLogPath: deps.usageLogPath,
          geminiOtelPath: deps.geminiOtelPath,
        }),
        runMcpAudit({ cwd: targetCwd, lang: effectiveLocale }),
      ]);

      const nonOkChecks = doctorReport.checks.filter((c) => c.severity !== "ok");
      const overallStatus =
        doctorReport.summary.error > 0
          ? "error"
          : doctorReport.summary.warn > 0
            ? "warn"
            : "ok";
      const deadEntrypoints = [...mcpReport.global.servers, ...mcpReport.project.servers]
        .filter((s) => s.dead_entrypoint)
        .map((s) => ({
          name: s.name,
          platform: s.platform,
          source_label: s.source_label,
          ...(s.dead_entrypoint_target ? { target: s.dead_entrypoint_target } : {}),
        }));

      const payload = {
        locale: effectiveLocale,
        status: overallStatus,
        summary: doctorReport.summary,
        mcp_summary: {
          ...mcpReport.combined,
          global_enabled: mcpReport.global.enabled_count,
          global_configured: mcpReport.global.configured_count,
          project_enabled: mcpReport.project.enabled_count,
          project_configured: mcpReport.project.configured_count,
          shadow_duplicates: mcpReport.shadow_duplicates,
          functional_overlaps: mcpReport.functional_overlaps,
          stale_caches_count: mcpReport.stale_caches.length,
          dead_entrypoints: deadEntrypoints,
        },
        rules_hygiene: doctorReport.rules_and_skills_audit
          ? {
              total_rules_count: doctorReport.rules_and_skills_audit.totals.rule_files,
              total_skills_count: doctorReport.rules_and_skills_audit.totals.skill_files,
              always_loaded_tokens: doctorReport.rules_and_skills_audit.totals.rules_tokens,
              skill_frontmatter_tokens:
                doctorReport.rules_and_skills_audit.totals.skill_frontmatter_tokens,
              total_resident_tokens: doctorReport.rules_and_skills_audit.totals.resident_tokens,
            }
          : null,
        telemetry_health: doctorReport.telemetry_health
          ? {
              agy_hook: doctorReport.telemetry_health.agy_hook,
              gemini_otel: doctorReport.telemetry_health.gemini_otel,
            }
          : null,
        mcp_checks: mcpReport.checks,
        doctor_issues: include_details ? doctorReport.checks : nonOkChecks,
        recommendations: mcpReport.recommendations,
        ...(include_details
          ? {
              global_servers: mcpReport.global.servers,
              project_servers: mcpReport.project.servers,
              stale_caches: mcpReport.stale_caches,
            }
          : {}),
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
      } catch (error) {
        return toToolErrorResult("audit_environment", error);
      }
    },
  );

  return server;
}

export async function startStdioServer(deps: ServerDependencies = {}): Promise<void> {
  const server = createAgycraftServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
