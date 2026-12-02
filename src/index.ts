import {
  formatDoctorCostReport,
  formatDoctorReport,
  runDoctor,
  runDoctorCost,
} from "./cli/doctor.js";
import type { CostSummaryWindow } from "./storage/rollups.js";
import { runPreflight, formatPreflightReport } from "./cli/preflight.js";
import { buildSetupInstructions } from "./cli/setup.js";
import { clearLocalData } from "./cli/clear-local-data.js";
import { appendUsageRecord } from "./collectors/agy-hook.js";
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
      "  MODELCRAFT_DATA_URL    Base URL override (default: https://modelcraft.dev/data/v1)",
      "",
      "Exit codes:",
      "  0  overall_status is operational, no active_incidents, all surfaces operational, no 429/503 sources",
      "  1  degraded, active incident, 429/503 source error, or network/timeout failure",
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
      "  agycraft-mcp preflight [--json] Check live ModelCraft status.json (exits 1 if degraded/429/503)",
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
