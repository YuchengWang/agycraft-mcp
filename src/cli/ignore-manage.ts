import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { GEMINIIGNORE_TEMPLATE } from "./doctor.js";

export type IgnoreInitStatus = "created" | "updated" | "unchanged" | "error";

export interface IgnoreInitOptions {
  dir?: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface IgnoreInitResult {
  ok: boolean;
  status: IgnoreInitStatus;
  target_path: string;
  added_rules: string[];
  dry_run: boolean;
  message: string;
}

/**
 * Extract non-empty, non-comment rule lines from a .geminiignore content string.
 */
export function extractIgnoreRules(content: string): string[] {
  const seen = new Set<string>();
  const rules: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      rules.push(trimmed);
    }
  }

  return rules;
}

export async function runIgnoreInit(options: IgnoreInitOptions = {}): Promise<IgnoreInitResult> {
  const targetDir = resolve(options.dir ?? process.cwd());
  const targetPath = join(targetDir, ".geminiignore");
  const dryRun = Boolean(options.dryRun);
  const templateRules = extractIgnoreRules(GEMINIIGNORE_TEMPLATE);

  try {
    if (!existsSync(targetPath)) {
      const content = GEMINIIGNORE_TEMPLATE.endsWith("\n")
        ? GEMINIIGNORE_TEMPLATE
        : `${GEMINIIGNORE_TEMPLATE}\n`;

      if (!dryRun) {
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, content, "utf8");
      }

      return {
        ok: true,
        status: "created",
        target_path: targetPath,
        added_rules: templateRules,
        dry_run: dryRun,
        message: dryRun
          ? `Would create ${targetPath} with ${templateRules.length} template rules.`
          : `Created ${targetPath} with ${templateRules.length} template rules.`,
      };
    }

    const existingContent = await readFile(targetPath, "utf8");
    const existingRules = new Set(extractIgnoreRules(existingContent));
    const missingRules = templateRules.filter((rule) => !existingRules.has(rule));

    if (missingRules.length === 0) {
      return {
        ok: true,
        status: "unchanged",
        target_path: targetPath,
        added_rules: [],
        dry_run: dryRun,
        message: `All template rules are already present in ${targetPath}.`,
      };
    }

    const prefix =
      existingContent.length === 0
        ? ""
        : existingContent.endsWith("\n\n") || existingContent.endsWith("\r\n\r\n")
          ? ""
          : existingContent.endsWith("\n")
            ? "\n"
            : "\n\n";
    const appendBlock = `${prefix}# Added by agycraft-mcp ignore init\n${missingRules.join("\n")}\n`;
    const nextContent = `${existingContent}${appendBlock}`;

    if (!dryRun) {
      await writeFile(targetPath, nextContent, "utf8");
    }

    return {
      ok: true,
      status: "updated",
      target_path: targetPath,
      added_rules: missingRules,
      dry_run: dryRun,
      message: dryRun
        ? `Would append ${missingRules.length} missing rule(s) to ${targetPath}.`
        : `Appended ${missingRules.length} missing rule(s) to ${targetPath}.`,
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      target_path: targetPath,
      added_rules: [],
      dry_run: dryRun,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function formatIgnoreInitResult(result: IgnoreInitResult, json = false): string {
  if (json) {
    return JSON.stringify(result, null, 2);
  }

  const lines: string[] = [];
  const dryPrefix = result.dry_run ? "[dry-run] " : "";
  lines.push(`${dryPrefix}agycraft-mcp ignore init`);
  lines.push(`  status: ${result.status}`);
  lines.push(`  target: ${result.target_path}`);
  lines.push(`  added_rules: ${result.added_rules.length}`);
  if (result.added_rules.length > 0) {
    for (const rule of result.added_rules) {
      lines.push(`    + ${rule}`);
    }
  }
  lines.push(`  message: ${result.message}`);
  return lines.join("\n");
}
