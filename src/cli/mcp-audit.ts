import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  analyzeMcpAudit,
  type AuditedMcpServer,
  type McpAuditReport,
} from "../analyzers/mcp-audit.js";
import { resolveLocale, type SupportedLocale } from "../i18n.js";
import { formatShanghaiDate, getTraceDir } from "../utils/trace-logger.js";

export interface RunMcpAuditOptions {
  cwd?: string;
  homeDir?: string;
  geminiDir?: string;
  claudeJsonPath?: string;
  codexConfigPath?: string;
  cursorMcpPath?: string;
  lang?: string;
  topN?: number;
  traceDir?: string;
  observedToolUsage?: Record<string, number>;
}

async function loadRecentObservedToolUsage(
  traceDir: string,
  days = 7,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const nowMs = Date.now();
  for (let i = 0; i < days; i++) {
    const date = formatShanghaiDate(nowMs - i * 86_400_000);
    try {
      const content = await readFile(join(traceDir, `${date}.jsonl`), "utf8");
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.stage === "hook_guard" && typeof row.tool === "string" && row.tool) {
            counts[row.tool] = (counts[row.tool] ?? 0) + 1;
          }
        } catch {
          // ignore malformed trace line
        }
      }
    } catch {
      // ignore missing day file
    }
  }
  return counts;
}

export async function runMcpAudit(
  options?: RunMcpAuditOptions,
): Promise<McpAuditReport> {
  const locale = resolveLocale(options?.lang);
  const observedToolUsage =
    options?.observedToolUsage ??
    (await loadRecentObservedToolUsage(options?.traceDir ?? getTraceDir()));
  return analyzeMcpAudit({
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options?.geminiDir ? { geminiDir: options.geminiDir } : {}),
    ...(options?.claudeJsonPath ? { claudeJsonPath: options.claudeJsonPath } : {}),
    ...(options?.codexConfigPath ? { codexConfigPath: options.codexConfigPath } : {}),
    ...(options?.cursorMcpPath ? { cursorMcpPath: options.cursorMcpPath } : {}),
    ...(options?.topN !== undefined ? { topN: options.topN } : {}),
    ...(Object.keys(observedToolUsage).length > 0 ? { observedToolUsage } : {}),
    locale,
  });
}

function formatServerLines(srv: AuditedMcpServer, locale: SupportedLocale): string[] {
  const statusTag = srv.enabled
    ? srv.loading_mode
    : locale === "zh"
      ? "disabled"
      : "disabled";
  const scopeTag = srv.plugin_name ? `${srv.scope}:${srv.plugin_name}` : srv.scope;
  const cacheTag = srv.has_cache ? "" : locale === "zh" ? " [无本地缓存]" : " [no-cache]";
  const deadTag = srv.dead_entrypoint
    ? locale === "zh"
      ? " [入口失效]"
      : " [DEAD ENTRYPOINT]"
    : "";
  const zombieTag = srv.zombie_candidate
    ? locale === "zh"
      ? " [近7天0调用]"
      : " [0 calls/7d]"
    : "";
  const lines = [
    `  - ${srv.name} [${srv.platform} | ${scopeTag} | ${statusTag}]${cacheTag}${deadTag}${zombieTag} (${srv.source_label}): ${srv.tool_count} tools | per-turn ~${srv.effective_per_turn_tokens.toLocaleString()} tok | full-schema ~${srv.full_schema_tokens.toLocaleString()} tok | instructions ~${srv.instructions_tokens.toLocaleString()} tok`,
  ];
  if (srv.dead_entrypoint && srv.dead_entrypoint_target) {
    lines.push(
      locale === "zh"
        ? `      失效入口: ${srv.dead_entrypoint_target}`
        : `      Dead entrypoint: ${srv.dead_entrypoint_target}`,
    );
  }
  if (srv.top_heavy_tools.length > 0) {
    const topTools = srv.top_heavy_tools
      .map((t) => `${t.name} (~${t.tokens.toLocaleString()} tok)`)
      .join(", ");
    lines.push(
      locale === "zh"
        ? `      Top-3 重型工具: ${topTools}`
        : `      Top-3 heavy tools: ${topTools}`,
    );
  }
  return lines;
}

export function formatMcpAuditReport(
  report: McpAuditReport,
  lang?: SupportedLocale,
): string {
  const locale = lang ?? report.locale;
  const lines: string[] = [];

  if (locale === "zh") {
    lines.push("agycraft-mcp mcp-audit (100% 本地静态分析，零子进程启动，零密钥/路径泄露)");
    lines.push("========================================================================");
    lines.push("");
    lines.push("【Token 消耗机制说明】");
    lines.push(
      "  1. 每轮 Lazy 清单 (per-turn lazy manifest): 仅将 `# <server>\\nLazy:\\n<tool1>...` 注入每轮系统上下文。",
    );
    lines.push(
      "  2. 每轮 Eager 全量 (per-turn eager full schema): 若配置为 eager，则每轮都会注入全部工具 JSON Schema + instructions.md。",
    );
    lines.push(
      "  3. 按需读取 (on-demand read_file + instructions.md): Lazy 工具仅在被调用时才将对应 <tool>.json 与 instructions.md 读入当前会话。",
    );
    lines.push("");
    lines.push("【双维总览 (Global vs Project)】");
    lines.push(
      `  - Global (全局 + 全局插件): ${report.global.enabled_count}/${report.global.configured_count} 启用 | ${report.global.tool_count} tools | 每轮 ~${report.global.per_turn_tokens.toLocaleString()} tok | 全量潜力 ~${report.global.full_schema_tokens.toLocaleString()} tok`,
    );
    lines.push(
      `  - Project (项目 + 项目插件): ${report.project.enabled_count}/${report.project.configured_count} 启用 | ${report.project.tool_count} tools | 每轮 ~${report.project.per_turn_tokens.toLocaleString()} tok | 全量潜力 ~${report.project.full_schema_tokens.toLocaleString()} tok`,
    );
    lines.push(
      `  - 合计 (Combined): ${report.combined.active_servers}/${report.combined.configured_servers} 活跃服务 | ${report.combined.total_tools} tools | 每轮常驻 ~${report.combined.per_turn_manifest_tokens.toLocaleString()} tok | 全量 Schema ~${report.combined.full_schema_tokens.toLocaleString()} tok | Lazy 节省 ~${report.combined.estimated_lazy_savings_tokens.toLocaleString()} tok (${report.combined.estimated_lazy_savings_pct}%)`,
    );
  } else {
    lines.push("agycraft-mcp mcp-audit (100% local static audit, zero subprocesses, zero secrets/paths)");
    lines.push("=====================================================================================");
    lines.push("");
    lines.push("How Tokens Are Consumed:");
    lines.push(
      "  1. Per-turn lazy manifest: `# <server>\\nLazy:\\n<tool1>...` is injected into every turn (~compact baseline).",
    );
    lines.push(
      "  2. Per-turn eager full schema: servers marked `eager` inject all `<tool>.json` + `instructions.md` into every turn.",
    );
    lines.push(
      "  3. On-demand read_file(schema) + instructions.md: lazy tools only load their full JSON schema into context when invoked.",
    );
    lines.push("");
    lines.push("Global vs Project Breakdown:");
    lines.push(
      `  - Global (global + plugins): ${report.global.enabled_count}/${report.global.configured_count} enabled | ${report.global.tool_count} tools | per-turn ~${report.global.per_turn_tokens.toLocaleString()} tok | full schema ~${report.global.full_schema_tokens.toLocaleString()} tok`,
    );
    lines.push(
      `  - Project (project + plugins): ${report.project.enabled_count}/${report.project.configured_count} enabled | ${report.project.tool_count} tools | per-turn ~${report.project.per_turn_tokens.toLocaleString()} tok | full schema ~${report.project.full_schema_tokens.toLocaleString()} tok`,
    );
    lines.push(
      `  - Combined: ${report.combined.active_servers}/${report.combined.configured_servers} active | ${report.combined.total_tools} tools | per-turn ~${report.combined.per_turn_manifest_tokens.toLocaleString()} tok | full schema ~${report.combined.full_schema_tokens.toLocaleString()} tok | lazy savings ~${report.combined.estimated_lazy_savings_tokens.toLocaleString()} tok (${report.combined.estimated_lazy_savings_pct}%)`,
    );
  }

  lines.push("");
  lines.push(locale === "zh" ? "--- Global MCP 明细 ---" : "--- Global MCP Servers ---");
  if (report.global.servers.length === 0) {
    lines.push(locale === "zh" ? "  (无全局 MCP 配置)" : "  (none)");
  } else {
    for (const srv of report.global.servers) {
      lines.push(...formatServerLines(srv, locale));
    }
  }

  lines.push("");
  lines.push(locale === "zh" ? "--- Project MCP 明细 ---" : "--- Project MCP Servers ---");
  if (report.project.servers.length === 0) {
    lines.push(locale === "zh" ? "  (无项目级 MCP 配置)" : "  (none)");
  } else {
    for (const srv of report.project.servers) {
      lines.push(...formatServerLines(srv, locale));
    }
  }

  if (report.stale_caches.length > 0) {
    lines.push("");
    lines.push(locale === "zh" ? "--- 未引用本地缓存 (Stale Caches) ---" : "--- Unreferenced Cached Schemas ---");
    for (const stale of report.stale_caches) {
      lines.push(
        `  - ${stale.name}: ${stale.tool_count} tools | ~${stale.full_schema_tokens.toLocaleString()} tok (${stale.schema_bytes} B)`,
      );
    }
  }

  if (report.checks.length > 0 || report.recommendations.length > 0) {
    lines.push("");
    lines.push(locale === "zh" ? "--- 诊断与优化建议 ---" : "--- Diagnostics & Recommendations ---");
    for (const chk of report.checks) {
      const badge = chk.severity === "error" ? "[ERR]" : chk.severity === "warn" ? "[WARN]" : "[INFO]";
      lines.push(`  ${badge} ${chk.title}`);
      lines.push(`        ${chk.detail}`);
      if (chk.fix_hint) {
        lines.push(`        ${locale === "zh" ? "建议" : "Fix"}: ${chk.fix_hint}`);
      }
    }
    if (report.recommendations.length > 0) {
      lines.push("");
      lines.push(locale === "zh" ? "可执行建议:" : "Actionable Recommendations:");
      for (const rec of report.recommendations) {
        lines.push(`  * ${rec}`);
      }
    }
  }

  lines.push(
    "",
    `╭─ agycraft-mcp MCP Diet Receipt (100% local) ──────────────────────────`,
    `│ Active: ${report.combined.active_servers}/${report.combined.configured_servers} servers (${report.combined.total_tools} tools)`,
    `│ Schema: ${report.combined.full_schema_tokens.toLocaleString()} tok → Lazy: ${report.combined.per_turn_manifest_tokens.toLocaleString()} tok (${report.combined.estimated_lazy_savings_pct}% saved/turn)`,
    "│ Try it: npx -y agycraft-mcp@latest mcp-audit",
    "╰───────────────────────────────────────────────────────────────────────",
  );

  return lines.join("\n");
}
