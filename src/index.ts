import {
  formatDoctorCostReport,
  formatDoctorReport,
  runDoctor,
  runDoctorCost,
} from "./cli/doctor.js";
import { formatMcpAuditReport, runMcpAudit } from "./cli/mcp-audit.js";
import type { CostSummaryWindow } from "./storage/rollups.js";
import { runPreflight, formatPreflightReport } from "./cli/preflight.js";
import {
  formatHookCheckOutput,
  parseStopHookContext,
  runHookCheck,
  type HookCheckFormat,
} from "./cli/hook-check.js";
import {
  formatHookGuardDecision,
  readStdinWithTimeout,
  runHookGuardFormatted,
  type HookGuardFormat,
} from "./cli/hook-guard.js";
import {
  formatHookManageResult,
  runHookDisable,
  runHookEnable,
  runHookStatus,
  type HookKind,
  type HookTarget,
} from "./cli/hook-manage.js";
import { formatIgnoreInitResult, runIgnoreInit } from "./cli/ignore-manage.js";
import {
  formatTelemetryManageResult,
  runTelemetryDisable,
  runTelemetryEnable,
  runTelemetryStatus,
} from "./cli/telemetry-manage.js";
import { buildSetupInstructions } from "./cli/setup.js";
import {
  formatTraceSummaryReport,
  runTraceSummary,
} from "./cli/trace-summary.js";
import { formatWrappedReport, runWrapped } from "./cli/wrapped.js";
import { runUpgrade } from "./cli/upgrade.js";
import { clearLocalData } from "./cli/clear-local-data.js";
import { appendUsageRecord } from "./collectors/agy-hook.js";
import { evaluateAndWriteAnomaly } from "./utils/anomaly-bridge.js";
import { startStdioServer } from "./server.js";

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function printPreflightHelp(): void {
  console.log(
    [
      "agycraft-mcp preflight — Live ModelCraft cloud status guard",
      "",
      "Usage:",
      "  agycraft-mcp preflight [--json]",
      "",
      "Environment:",
      "  MODELCRAFT_STATUS_URL  Full URL override for status.json",
      "  AGYCRAFT_DATA_URL      Base URL override (alias: MODELCRAFT_DATA_URL; default: multi-source jsDelivr -> GitHub Pages -> GitHub Raw)",
      "",
      "Exit codes:",
      "  0  overall_status is operational, no active_incidents, all surfaces operational, no 429/503 sources",
      "  1  degraded, active incident, 429/503 source error, or network/timeout failure",
    ].join("\n"),
  );
}

function printIgnoreHelp(): void {
  console.log(
    [
      "agycraft-mcp ignore — Manage .geminiignore rules",
      "",
      "Usage:",
      "  agycraft-mcp ignore init [--dir <path>] [--dry-run] [--json]",
      "",
      "Options:",
      "  --dir <path>  Target directory containing .geminiignore (default: cwd)",
      "  --dry-run     Preview changes without writing .geminiignore",
      "  --json        Output structured JSON",
    ].join("\n"),
  );
}

function printTelemetryHelp(): void {
  console.log(
    [
      "agycraft-mcp telemetry — Manage privacy-safe local Gemini CLI telemetry in settings.json",
      "",
      "Usage:",
      "  agycraft-mcp telemetry enable [--settings <path>] [--dry-run] [--json]",
      "  agycraft-mcp telemetry disable [--settings <path>] [--dry-run] [--json]",
      "  agycraft-mcp telemetry status [--settings <path>] [--json]",
      "",
      "Options:",
      "  --settings <path> Override target settings.json path (default: ~/.gemini/settings.json)",
      "  --dry-run         Preview changes without writing files",
      "  --json            Output structured JSON",
    ].join("\n"),
  );
}

function printHookHelp(): void {
  console.log(
    [
      "agycraft-mcp hook — Manage Stop / PostInvocation lifecycle hooks in settings.json / hooks.json",
      "",
      "Usage:",
      "  agycraft-mcp hook enable [--kind stop|record] [--target agy|gemini|both] [--settings <path>] [--command <cmd>] [--local] [--lang en|zh|auto] [--dry-run] [--json]",
      "  agycraft-mcp hook disable [--kind stop|record] [--target agy|gemini|both] [--settings <path>] [--dry-run] [--json]",
      "  agycraft-mcp hook status [--kind stop|record] [--target agy|gemini|both] [--settings <path>] [--json]",
      "",
      "Options:",
      "  --kind <name>     Hook kind: stop (default, settings.json Stop) or record (~/.gemini/config/hooks.json PostInvocation)",
      "  --target <name>   Target settings.json: agy (default), gemini, or both (stop kind)",
      "  --settings <path> Override target settings.json / hooks.json path directly",
      "  --command <cmd>   Custom hook command string (enable only)",
      "  --local           Use local dist/index.js path instead of npx (enable only)",
      "  --lang <val>      Append --lang en|zh|auto to generated hook-check command",
      "  --dry-run         Preview changes without writing files",
      "  --json            Output structured JSON",
    ].join("\n"),
  );
}

function printHelp(): void {
  console.log(
    [
      "agycraft-mcp — Privacy-first local MCP server & CLI doctor for Antigravity (AGY) & Gemini CLI",
      "",
      "Usage:",
      "  agycraft-mcp [--lang en|zh|auto] Start Stdio MCP Server (default)",
      "  agycraft-mcp doctor [--cost] [--window 5h|24h|7d] [--lang en|zh|auto] [--json]",
      "                                 Run offline preflight & hygiene check or readonly cost breakdown",
      "  agycraft-mcp mcp-audit [--cwd <path>] [--lang en|zh|auto] [--json]",
      "                                 Static MCP server & schema token audit (Global vs Project)",
      "  agycraft-mcp preflight [--json] Check live ModelCraft status.json (exits 1 if degraded/429/503)",
      "  agycraft-mcp ignore init [--dir <path>] [--dry-run] [--json]",
      "                                 Initialize or append missing .geminiignore rules",
      "  agycraft-mcp telemetry <enable|disable|status> [--settings <path>] [--dry-run] [--json]",
      "                                 Manage privacy-safe local Gemini CLI telemetry",
      "  agycraft-mcp hook <enable|disable|status> [--kind stop|record] [options]",
      "                                 Manage Stop / PostInvocation record hook registration",
      "  agycraft-mcp hook-check [--transcript <path>] [--state-file <path>] [--format auto|agy|claude-code] [--json] [--lang en|zh|auto]",
      "                                 Lightweight O(1) Stop/PostToolUse lifecycle check (always exits 0)",
      "  agycraft-mcp hook-guard [--format auto|agy|claude-code] [--transcript <path>] [--state-file <path>] [--lang en|zh|auto]",
      "                                 PreToolUse in-flight circuit breaker for AGY & Claude Code (fail-open, always exits 0)",
      "  agycraft-mcp trace-summary [--date YYYY-MM-DD] [--baseline YYYY-MM-DD] [--json]",
      "                                 Summarize agycraft + agy-fast traces and token usage vs baseline",
      "  agycraft-mcp wrapped [--window 5h|24h|7d] [--lang en|zh|auto] [--json]",
      "                                 Print a privacy-safe, shareable AI coding stats card",
      "  agycraft-mcp upgrade [--dry-run] [--lang en|zh|auto] [--json]",
      "                                 Check npm registry and upgrade global agycraft-mcp@latest",
      "  agycraft-mcp setup             Print non-destructive, opt-in AGY / Gemini CLI setup snippets",
      "  agycraft-mcp record            Read hook JSON from stdin and append strictly whitelisted numeric metrics",
      "  agycraft-mcp clear-local-data  Safely delete ~/.config/agycraft/usage.jsonl and cache",
      "  agycraft-mcp --help            Show this help message",
      "",
      "Independent community project (ModelCraft). Not affiliated with or endorsed by Google.",
    ].join("\n"),
  );
}

function extractLangArg(argv: string[]): { lang?: string; rest: string[] } {
  const rest: string[] = [];
  let lang: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--lang") {
      const next = argv[i + 1];
      if (next !== "en" && next !== "zh" && next !== "auto") {
        throw new Error(`Invalid --lang value "${next ?? ""}". Expected: en, zh, or auto.`);
      }
      lang = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--lang=")) {
      const val = arg.slice("--lang=".length);
      if (val !== "en" && val !== "zh" && val !== "auto") {
        throw new Error(`Invalid --lang value "${val}". Expected: en, zh, or auto.`);
      }
      lang = val;
      continue;
    }
    rest.push(arg);
  }
  return { lang, rest };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  let langArg: string | undefined;
  let restArgv: string[];
  try {
    const parsed = extractLangArg(argv);
    langArg = parsed.lang;
    restArgv = parsed.rest;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }
  const cmd = restArgv[0];

  if (!cmd) {
    await startStdioServer({ defaultLang: langArg });
    return;
  }

  switch (cmd) {
    case "doctor": {
      const asJson = restArgv.includes("--json");
      const withCost = restArgv.includes("--cost");
      if (withCost) {
        let windowArg: CostSummaryWindow = "24h";
        const winIdx = restArgv.indexOf("--window");
        if (winIdx !== -1) {
          const val = restArgv[winIdx + 1];
          if (val !== "5h" && val !== "24h" && val !== "7d") {
            console.error(`Invalid --window value "${val ?? ""}". Expected: 5h, 24h, or 7d.`);
            process.exitCode = 1;
            return;
          }
          windowArg = val;
        }
        const costReport = await runDoctorCost({ window: windowArg });
        if (asJson) {
          console.log(JSON.stringify(costReport, null, 2));
        } else {
          console.log(formatDoctorCostReport(costReport));
        }
        return;
      }

      let authModeArg: string | undefined;
      const authIdx = restArgv.indexOf("--auth-mode");
      if (authIdx !== -1 && restArgv[authIdx + 1]) {
        authModeArg = restArgv[authIdx + 1];
      }
      const report = await runDoctor({
        ...(authModeArg ? { authMode: authModeArg } : {}),
        ...(langArg ? { lang: langArg } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      return;
    }

    case "mcp-audit": {
      if (restArgv.includes("--help") || restArgv.includes("-h")) {
        console.log(
          [
            "agycraft-mcp mcp-audit — Static MCP server & token consumption audit",
            "",
            "Usage:",
            "  agycraft-mcp mcp-audit [--cwd <path>] [--lang en|zh|auto] [--json]",
            "",
            "Options:",
            "  --cwd <path>          Project root to inspect for .mcp.json / .agent/plugins (default: cwd)",
            "  --lang <en|zh|auto>   Output language (default: auto)",
            "  --json                Output structured JSON",
          ].join("\n"),
        );
        return;
      }
      const asJson = restArgv.includes("--json");
      let cwdArg: string | undefined;
      for (let i = 1; i < restArgv.length; i += 1) {
        const arg = restArgv[i];
        if (arg === "--cwd") {
          const val = restArgv[++i];
          if (!val) {
            console.error("Missing value for --cwd.");
            process.exitCode = 1;
            return;
          }
          cwdArg = val;
        } else if (arg?.startsWith("--cwd=")) {
          const val = arg.slice("--cwd=".length);
          if (!val) {
            console.error("Missing value for --cwd.");
            process.exitCode = 1;
            return;
          }
          cwdArg = val;
        }
      }
      const auditReport = await runMcpAudit({
        ...(cwdArg ? { cwd: cwdArg } : {}),
        ...(langArg ? { lang: langArg } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(auditReport, null, 2));
      } else {
        console.log(formatMcpAuditReport(auditReport));
      }
      return;
    }

    case "preflight": {
      if (restArgv.includes("--help") || restArgv.includes("-h")) {
        printPreflightHelp();
        return;
      }
      const asJson = restArgv.includes("--json");
      const result = await runPreflight();
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatPreflightReport(result));
      }
      process.exitCode = result.exit_code;
      return;
    }

    case "ignore": {
      const sub = restArgv[1];
      if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
        printIgnoreHelp();
        return;
      }
      if (sub !== "init") {
        console.error(`Unknown ignore subcommand: ${sub}`);
        printIgnoreHelp();
        process.exitCode = 1;
        return;
      }

      const subArgs = restArgv.slice(2);
      if (subArgs.includes("--help") || subArgs.includes("-h")) {
        printIgnoreHelp();
        return;
      }

      let dir: string | undefined;
      let dryRun = false;
      let asJson = false;

      try {
        for (let i = 0; i < subArgs.length; i += 1) {
          const arg = subArgs[i];
          if (arg === undefined) {
            continue;
          }
          if (arg === "--json") {
            asJson = true;
            continue;
          }
          if (arg === "--dry-run") {
            dryRun = true;
            continue;
          }
          if (arg === "--dir" || arg.startsWith("--dir=")) {
            const val = arg === "--dir" ? subArgs[++i] : arg.slice("--dir=".length);
            if (!val) {
              throw new Error("Missing value for --dir.");
            }
            dir = val;
            continue;
          }
          throw new Error(`Unknown option for ignore init: ${arg}`);
        }

        const result = await runIgnoreInit({
          ...(dir ? { dir } : {}),
          ...(dryRun ? { dryRun: true } : {}),
          ...(asJson ? { json: true } : {}),
        });

        console.log(formatIgnoreInitResult(result, asJson));
        process.exitCode = result.ok ? 0 : 1;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
      return;
    }

    case "telemetry": {
      const sub = restArgv[1];
      if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
        printTelemetryHelp();
        return;
      }
      if (sub !== "enable" && sub !== "disable" && sub !== "status") {
        console.error(`Unknown telemetry subcommand: ${sub}`);
        printTelemetryHelp();
        process.exitCode = 1;
        return;
      }

      const subArgs = restArgv.slice(2);
      if (subArgs.includes("--help") || subArgs.includes("-h")) {
        printTelemetryHelp();
        return;
      }

      let settingsPath: string | undefined;
      let dryRun = false;
      let asJson = false;

      try {
        for (let i = 0; i < subArgs.length; i += 1) {
          const arg = subArgs[i];
          if (arg === undefined) {
            continue;
          }
          if (arg === "--json") {
            asJson = true;
            continue;
          }
          if (arg === "--dry-run") {
            dryRun = true;
            continue;
          }
          if (arg === "--settings" || arg.startsWith("--settings=")) {
            const val = arg === "--settings" ? subArgs[++i] : arg.slice("--settings=".length);
            if (!val) {
              throw new Error("Missing value for --settings.");
            }
            settingsPath = val;
            continue;
          }
          throw new Error(`Unknown option for telemetry ${sub}: ${arg}`);
        }

        const result =
          sub === "enable"
            ? await runTelemetryEnable({
                ...(settingsPath ? { settingsPath } : {}),
                ...(dryRun ? { dryRun: true } : {}),
              })
            : sub === "disable"
              ? await runTelemetryDisable({
                  ...(settingsPath ? { settingsPath } : {}),
                  ...(dryRun ? { dryRun: true } : {}),
                })
              : await runTelemetryStatus({
                  ...(settingsPath ? { settingsPath } : {}),
                });

        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatTelemetryManageResult(result));
        }
        process.exitCode = result.ok ? 0 : 1;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
      return;
    }

    case "hook": {
      const sub = restArgv[1];
      if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
        printHookHelp();
        return;
      }
      if (sub !== "enable" && sub !== "disable" && sub !== "status") {
        console.error(`Unknown hook subcommand: ${sub}`);
        printHookHelp();
        process.exitCode = 1;
        return;
      }

      const subArgs = restArgv.slice(2);
      if (subArgs.includes("--help") || subArgs.includes("-h")) {
        printHookHelp();
        return;
      }

      let kind: HookKind = "stop";
      let target: HookTarget = "agy";
      let settingsPath: string | undefined;
      let command: string | undefined;
      let local = false;
      let dryRun = false;
      let asJson = false;

      try {
        for (let i = 0; i < subArgs.length; i += 1) {
          const arg = subArgs[i];
          if (arg === undefined) {
            continue;
          }
          if (arg === "--json") {
            asJson = true;
            continue;
          }
          if (arg === "--dry-run") {
            dryRun = true;
            continue;
          }
          if (arg === "--local") {
            local = true;
            continue;
          }
          if (arg === "--kind" || arg.startsWith("--kind=")) {
            const val = arg === "--kind" ? subArgs[++i] : arg.slice("--kind=".length);
            if (val !== "stop" && val !== "record") {
              throw new Error(`Invalid --kind value "${val ?? ""}". Expected: stop or record.`);
            }
            kind = val;
            continue;
          }
          if (arg === "--target" || arg.startsWith("--target=")) {
            const val = arg === "--target" ? subArgs[++i] : arg.slice("--target=".length);
            if (val !== "agy" && val !== "gemini" && val !== "both") {
              throw new Error(`Invalid --target value "${val ?? ""}". Expected: agy, gemini, or both.`);
            }
            target = val;
            continue;
          }
          if (arg === "--settings" || arg.startsWith("--settings=")) {
            const val = arg === "--settings" ? subArgs[++i] : arg.slice("--settings=".length);
            if (!val) {
              throw new Error("Missing value for --settings.");
            }
            settingsPath = val;
            continue;
          }
          if (arg === "--command" || arg.startsWith("--command=")) {
            const val = arg === "--command" ? subArgs[++i] : arg.slice("--command=".length);
            if (val === undefined) {
              throw new Error("Missing value for --command.");
            }
            command = val;
            continue;
          }
          throw new Error(`Unknown option for hook ${sub}: ${arg}`);
        }

        const result =
          sub === "enable"
            ? await runHookEnable({
                kind,
                target,
                ...(settingsPath ? { settingsPath } : {}),
                ...(command !== undefined ? { command } : {}),
                ...(local ? { local: true } : {}),
                ...(langArg ? { lang: langArg } : {}),
                ...(dryRun ? { dryRun: true } : {}),
              })
            : sub === "disable"
              ? await runHookDisable({
                  kind,
                  target,
                  ...(settingsPath ? { settingsPath } : {}),
                  ...(dryRun ? { dryRun: true } : {}),
                })
              : await runHookStatus({
                  kind,
                  target,
                  ...(settingsPath ? { settingsPath } : {}),
                });

        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatHookManageResult(result));
        }
        process.exitCode = result.ok ? 0 : 1;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
      return;
    }

    case "hook-check": {
      const asJson = restArgv.includes("--json");
      let transcriptPath: string | undefined;
      let stateFilePath: string | undefined;
      let formatArg: HookCheckFormat = "auto";

      for (let i = 1; i < restArgv.length; i += 1) {
        const arg = restArgv[i];
        if (arg === "--transcript" && restArgv[i + 1]) {
          transcriptPath = restArgv[++i];
        } else if (arg === "--state-file" && restArgv[i + 1]) {
          stateFilePath = restArgv[++i];
        } else if (arg === "--format" || arg?.startsWith("--format=")) {
          const val =
            arg === "--format"
              ? restArgv[++i]
              : arg.slice("--format=".length);
          if (val !== "auto" && val !== "agy" && val !== "claude-code") {
            console.error(
              `Invalid --format value "${val ?? ""}". Expected: auto, agy, or claude-code.`,
            );
            process.exitCode = 1;
            return;
          }
          formatArg = val;
        }
      }

      try {
        const rawStdin = asJson
          ? ""
          : await readStdinWithTimeout(250).catch(() => "");
        const stopCtx = parseStopHookContext(rawStdin, formatArg);
        const resolvedTranscript = transcriptPath ?? stopCtx.transcriptPath;
        const result = await runHookCheck({
          ...(resolvedTranscript ? { transcriptPath: resolvedTranscript } : {}),
          ...(stateFilePath ? { stateFilePath } : {}),
          ...(langArg ? { lang: langArg } : {}),
        });
        if (asJson) {
          console.log(
            JSON.stringify({
              ...result.decision,
              transcript_found: result.transcript_found,
              ...(result.metrics
                ? {
                    session_hash: result.metrics.session_hash,
                    current_input_tokens: result.metrics.current_input_tokens,
                    recent_cache_hit_pct: result.metrics.recent_cache_hit_pct,
                  }
                : {}),
            }),
          );
        } else {
          console.log(
            JSON.stringify(
              formatHookCheckOutput(
                result,
                stopCtx.format,
                stopCtx.stopHookActive,
              ),
            ),
          );
        }
      } catch {
        // Non-blocking hook: always exit 0
        if (!asJson) {
          console.log("{}");
        }
      }
      process.exitCode = 0;
      return;
    }

    case "hook-guard": {
      let transcriptPath: string | undefined;
      let stateFilePath: string | undefined;
      let formatArg: HookGuardFormat = "auto";

      for (let i = 1; i < restArgv.length; i += 1) {
        const arg = restArgv[i];
        if (arg === "--transcript" && restArgv[i + 1]) {
          transcriptPath = restArgv[++i];
        } else if (arg === "--state-file" && restArgv[i + 1]) {
          stateFilePath = restArgv[++i];
        } else if (arg === "--format" || arg?.startsWith("--format=")) {
          const val =
            arg === "--format"
              ? restArgv[++i]
              : arg.slice("--format=".length);
          if (val !== "auto" && val !== "agy" && val !== "claude-code") {
            console.error(
              `Invalid --format value "${val ?? ""}". Expected: auto, agy, or claude-code.`,
            );
            process.exitCode = 1;
            return;
          }
          formatArg = val;
        }
      }

      try {
        const { output } = await runHookGuardFormatted({
          ...(transcriptPath ? { transcriptPath } : {}),
          ...(stateFilePath ? { stateFilePath } : {}),
          ...(langArg ? { lang: langArg } : {}),
          format: formatArg,
        });
        console.log(JSON.stringify(output));
      } catch {
        console.log(
          JSON.stringify(
            formatHookGuardDecision(
              { decision: "allow" },
              formatArg === "claude-code" ? "claude-code" : "agy",
            ),
          ),
        );
      }
      process.exitCode = 0;
      return;
    }

    case "trace-summary": {
      if (restArgv.includes("--help") || restArgv.includes("-h")) {
        console.log(
          [
            "agycraft-mcp trace-summary — Compare daily traces & token usage against baseline",
            "",
            "Usage:",
            "  agycraft-mcp trace-summary [--date YYYY-MM-DD] [--baseline YYYY-MM-DD] [--json]",
            "",
            "Options:",
            "  --date <YYYY-MM-DD>      Target date in Asia/Shanghai (default: today)",
            "  --baseline <YYYY-MM-DD>  Baseline date in Asia/Shanghai (default: previous day)",
            "  --json                   Output structured JSON",
          ].join("\n"),
        );
        return;
      }

      const asJson = restArgv.includes("--json");
      let dateArg: string | undefined;
      let baselineArg: string | undefined;

      for (let i = 1; i < restArgv.length; i += 1) {
        const arg = restArgv[i];
        if (arg === "--date" || arg?.startsWith("--date=")) {
          const val = arg === "--date" ? restArgv[++i] : arg.slice("--date=".length);
          if (!val) {
            console.error("Missing value for --date.");
            process.exitCode = 1;
            return;
          }
          dateArg = val;
        } else if (arg === "--baseline" || arg?.startsWith("--baseline=")) {
          const val =
            arg === "--baseline" ? restArgv[++i] : arg.slice("--baseline=".length);
          if (!val) {
            console.error("Missing value for --baseline.");
            process.exitCode = 1;
            return;
          }
          baselineArg = val;
        }
      }

      const report = await runTraceSummary({
        ...(dateArg ? { date: dateArg } : {}),
        ...(baselineArg ? { baseline: baselineArg } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatTraceSummaryReport(report));
      }
      return;
    }

    case "wrapped": {
      if (restArgv.includes("--help") || restArgv.includes("-h")) {
        console.log(
          [
            "agycraft-mcp wrapped — Print a privacy-safe, shareable AI coding stats card",
            "",
            "Usage:",
            "  agycraft-mcp wrapped [--window 5h|24h|7d] [--lang en|zh|auto] [--json]",
            "",
            "Options:",
            "  --window <win>   Time window: 5h, 24h, or 7d (default)",
            "  --lang <lang>    Output language: en, zh, or auto",
            "  --json           Output structured JSON",
          ].join("\n"),
        );
        return;
      }

      const asJson = restArgv.includes("--json");
      let windowArg: CostSummaryWindow = "7d";
      for (let i = 1; i < restArgv.length; i += 1) {
        const arg = restArgv[i];
        if (arg === "--window" || arg?.startsWith("--window=")) {
          const val = arg === "--window" ? restArgv[++i] : arg.slice("--window=".length);
          if (val !== "5h" && val !== "24h" && val !== "7d") {
            console.error(`Invalid --window value "${val ?? ""}". Expected: 5h, 24h, or 7d.`);
            process.exitCode = 1;
            return;
          }
          windowArg = val;
        }
      }

      const report = await runWrapped({
        window: windowArg,
        ...(langArg ? { lang: langArg } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatWrappedReport(report));
      }
      return;
    }

    case "upgrade": {
      if (restArgv.includes("--help") || restArgv.includes("-h")) {
        console.log(
          [
            "agycraft-mcp upgrade — Check npm registry and upgrade global agycraft-mcp@latest",
            "",
            "Usage:",
            "  agycraft-mcp upgrade [--dry-run] [--lang en|zh|auto] [--json]",
            "",
            "Options:",
            "  --dry-run        Check for updates without running npm install -g",
            "  --lang <lang>    Output language: en, zh, or auto",
            "  --json           Output structured JSON",
          ].join("\n"),
        );
        return;
      }

      const asJson = restArgv.includes("--json");
      const dryRun = restArgv.includes("--dry-run");
      const result = await runUpgrade({
        dryRun,
        ...(langArg ? { lang: langArg } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(result.message);
      }
      if (result.status === "check_failed") {
        process.exitCode = 1;
      }
      return;
    }

    case "setup": {
      console.log(buildSetupInstructions());
      return;
    }

    case "clear-local-data": {
      const result = await clearLocalData();
      console.log(
        `Cleared local agycraft data (${result.removed.length} path(s) processed).`,
      );
      return;
    }

    case "record": {
      const raw = (await readStdinText()).trim();
      if (!raw) {
        return;
      }
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        await appendUsageRecord(parsed);
        await evaluateAndWriteAnomaly(parsed).catch(() => {});
      } catch {
        // Ignore malformed stdin payloads silently so hooks never break AGY turns
      }
      return;
    }

    case "-h":
    case "--help":
    case "help": {
      printHelp();
      return;
    }

    default: {
      console.error(`Unknown subcommand: ${cmd}`);
      printHelp();
      process.exitCode = 1;
    }
  }
}

// Run when invoked directly as CLI binary
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("index.js") ||
    process.argv[1].endsWith("index.ts") ||
    process.argv[1].endsWith("agycraft-mcp"));

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
