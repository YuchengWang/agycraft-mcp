import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import type { SupportedLocale } from "../i18n.js";
import {
  analyzeRuleSections,
  buildSectionAuditChecks,
  type LazyLoadCandidate,
  type RuleSectionDocument,
  type RuleSectionDuplicate,
} from "./rules-section-audit.js";

export type RuleScope =
  | "global_rule"
  | "plugin_rule"
  | "project_rule"
  | "global_skill"
  | "project_skill";

export type RulePlatform = "agy" | "claude-code" | "codex" | "cursor" | "shared";

export type AuditSeverity = "ok" | "warn" | "error";

export interface TokenEstimate {
  bytes: number;
  cjk_chars: number;
  ascii_chars: number;
  other_chars: number;
  tokens: number;
}

export interface AuditedRuleOrSkillItem {
  label: string;
  scope: RuleScope;
  platform: RulePlatform;
  kind: "rule" | "skill";
  bytes: number;
  resident_tokens: number;
  frontmatter_bytes?: number;
  frontmatter_tokens?: number;
  body_bytes?: number;
  body_tokens?: number;
  shadow_key?: string;
}

export interface RuleShadowDuplicate {
  primary_label: string;
  duplicate_label: string;
  match_type: "plugin_shadow" | "name_collision" | "content_overlap";
  overlap_pct: number;
}

export interface OversizeSkillFinding {
  label: string;
  scope: "global_skill" | "project_skill";
  body_bytes: number;
  body_kb: number;
  body_tokens: number;
  severity: "warn" | "error";
}

export interface RulesHygieneCheckSummary {
  id:
    | "rules_bloat"
    | "skill_frontmatter_bloat"
    | "rule_shadow_duplicate"
    | "skill_body_oversize"
    | "rule_section_duplicate"
    | "rule_lazy_load_candidate";
  severity: AuditSeverity;
  title: string;
  detail: string;
  fix_hint?: string;
}

export interface RulesAndSkillsAuditReport {
  locale: SupportedLocale;
  thresholds: {
    rules_bloat_warn_tokens: number;
    rules_bloat_critical_tokens: number;
    skill_frontmatter_warn_tokens: number;
    skill_count_warn: number;
    skill_body_warn_bytes: number;
    skill_body_critical_bytes: number;
  };
  totals: {
    rule_files: number;
    skill_files: number;
    total_files: number;
    deduplicated_symlinks: number;
    rules_bytes: number;
    rules_tokens: number;
    skill_frontmatter_bytes: number;
    skill_frontmatter_tokens: number;
    skill_body_bytes: number;
    skill_body_tokens: number;
    resident_bytes: number;
    resident_tokens: number;
  };
  checks: RulesHygieneCheckSummary[];
  top_resident_items: AuditedRuleOrSkillItem[];
  shadow_duplicates: RuleShadowDuplicate[];
  oversize_skills: OversizeSkillFinding[];
  section_duplicates?: RuleSectionDuplicate[];
  lazy_load_candidates?: LazyLoadCandidate[];
  estimated_resident_savings_tokens?: number;
  recommendations: string[];
}

export interface RulesHygieneOptions {
  cwd?: string;
  homeDir?: string;
  geminiDir?: string;
  agentsDir?: string;
  claudeDir?: string;
  codexDir?: string;
  cursorDir?: string;
  locale?: SupportedLocale;
  topN?: number;
}

export const RULES_BLOAT_WARN_TOKENS = 8_000;
export const RULES_BLOAT_CRITICAL_TOKENS = 12_000;
export const SKILL_FRONTMATTER_WARN_TOKENS = 2_500;
export const SKILL_COUNT_WARN = 15;
export const SKILL_BODY_WARN_BYTES = 20 * 1024;
export const SKILL_BODY_CRITICAL_BYTES = 30 * 1024;

interface DiscoveredFile {
  fullPath: string;
  label: string;
  scope: RuleScope;
  platform: RulePlatform;
  kind: "rule" | "skill";
  shadowKey?: string;
}

interface ParsedRuleFile {
  item: AuditedRuleOrSkillItem;
  normalizedLines: Set<string>;
  rawNormalizedHash: string;
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (cp >= 0x3000 && cp <= 0x303f) || // CJK Symbols and Punctuation
    (cp >= 0xff00 && cp <= 0xffef) || // Halfwidth and Fullwidth Forms
    (cp >= 0x3040 && cp <= 0x309f) || // Hiragana
    (cp >= 0x30a0 && cp <= 0x30ff) || // Katakana
    (cp >= 0xac00 && cp <= 0xd7af) // Hangul Syllables
  );
}

/**
 * CJK/ASCII-aware token estimator.
 * - CJK characters typically consume ~1.2 tokens each in modern BPE tokenizers.
 * - ASCII characters average ~0.25 tokens (chars / 4).
 * - Other non-ASCII symbols/emojis average ~0.5 tokens each.
 */
export function estimateTokens(text: string): TokenEstimate {
  const bytes = Buffer.byteLength(text, "utf8");
  let cjkChars = 0;
  let asciiChars = 0;
  let otherChars = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp <= 0x7f) {
      asciiChars += 1;
    } else if (isCjkCodePoint(cp)) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }

  const tokens = Math.ceil(cjkChars * 1.2 + asciiChars / 4 + otherChars * 0.5);
  return {
    bytes,
    cjk_chars: cjkChars,
    ascii_chars: asciiChars,
    other_chars: otherChars,
    tokens,
  };
}

/**
 * Split a SKILL.md document into YAML frontmatter (resident per turn) and body (on-demand).
 */
export function splitSkillFrontmatter(raw: string): {
  frontmatter: string;
  body: string;
  skillName?: string;
} {
  const cleaned = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(cleaned);
  if (!match) {
    return {
      frontmatter: "",
      body: cleaned,
    };
  }
  const yamlInner = match[1] ?? "";
  const body = match[2] ?? "";
  const fullFrontmatter = `---\n${yamlInner}\n---\n`;
  const nameMatch = /^name:\s*['"]?([a-zA-Z0-9._-]+)['"]?\s*$/m.exec(yamlInner);
  return {
    frontmatter: fullFrontmatter,
    body,
    skillName: nameMatch?.[1],
  };
}

function toPosixRel(baseDir: string, targetPath: string): string {
  return relative(baseDir, targetPath).split("\\").join("/");
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const s = await stat(filePath);
    return s.isFile();
  } catch {
    return false;
  }
}

async function listDirEntries(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries.map((e) => e.name).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function collectMarkdownFilesRecursive(
  dirPath: string,
  extensions: readonly string[] = [".md"],
): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }
  const hasAllowedExt = (name: string): boolean => {
    const lower = name.toLowerCase();
    return extensions.some((ext) => lower.endsWith(ext));
  };
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      try {
        const s = await stat(full);
        if (s.isDirectory()) {
          results.push(...(await collectMarkdownFilesRecursive(full, extensions)));
        } else if (s.isFile() && hasAllowedExt(entry.name)) {
          results.push(full);
        }
      } catch {
        // ignore broken symlinks
      }
    } else if (entry.isFile() && hasAllowedExt(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

async function discoverRulesAndSkills(options: {
  cwd: string;
  geminiDir: string;
  agentsDir: string;
  claudeDir: string;
  codexDir: string;
  cursorDir: string;
}): Promise<DiscoveredFile[]> {
  const { cwd, geminiDir, agentsDir, claudeDir, codexDir } = options;
  const discovered: DiscoveredFile[] = [];

  // 1. Global user rules (AGY)
  for (const fileName of ["GEMINI.md", "AGENTS.md"]) {
    const fullPath = join(geminiDir, fileName);
    if (await isRegularFile(fullPath)) {
      discovered.push({
        fullPath,
        label: `global:${fileName}`,
        scope: "global_rule",
        platform: "agy",
        kind: "rule",
      });
    }
  }
  const globalRulesDir = join(geminiDir, "rules");
  for (const fullPath of await collectMarkdownFilesRecursive(globalRulesDir)) {
    const rel = toPosixRel(globalRulesDir, fullPath);
    discovered.push({
      fullPath,
      label: `global:rules/${rel}`,
      scope: "global_rule",
      platform: "agy",
      kind: "rule",
      shadowKey: `rules/${rel}`,
    });
  }

  // 1b. Global user rules (Claude Code)
  const claudeGlobalFile = join(claudeDir, "CLAUDE.md");
  if (await isRegularFile(claudeGlobalFile)) {
    discovered.push({
      fullPath: claudeGlobalFile,
      label: "claude:CLAUDE.md",
      scope: "global_rule",
      platform: "claude-code",
      kind: "rule",
    });
  }
  const claudeGlobalRulesDir = join(claudeDir, "rules");
  for (const fullPath of await collectMarkdownFilesRecursive(claudeGlobalRulesDir)) {
    const rel = toPosixRel(claudeGlobalRulesDir, fullPath);
    discovered.push({
      fullPath,
      label: `claude:rules/${rel}`,
      scope: "global_rule",
      platform: "claude-code",
      kind: "rule",
      shadowKey: `rules/${rel}`,
    });
  }

  // 1c. Global user rules (Codex)
  const codexGlobalFile = join(codexDir, "AGENTS.md");
  if (await isRegularFile(codexGlobalFile)) {
    discovered.push({
      fullPath: codexGlobalFile,
      label: "codex:AGENTS.md",
      scope: "global_rule",
      platform: "codex",
      kind: "rule",
    });
  }

  // 2. Global plugin rules: ~/.gemini/config/plugins/*/rules/**/*.md & ~/.gemini/antigravity-cli/...
  const globalPluginsDir = join(geminiDir, "config", "plugins");
  for (const pluginName of await listDirEntries(globalPluginsDir)) {
    const pluginRulesDir = join(globalPluginsDir, pluginName, "rules");
    for (const fullPath of await collectMarkdownFilesRecursive(pluginRulesDir)) {
      const rel = toPosixRel(pluginRulesDir, fullPath);
      discovered.push({
        fullPath,
        label: `plugin:${pluginName}/rules/${rel}`,
        scope: "plugin_rule",
        platform: "agy",
        kind: "rule",
        shadowKey: `plugin:${pluginName}/rules/${rel}`,
      });
    }
  }

  const agyCliDir = join(geminiDir, "antigravity-cli");
  for (const subRulesBase of [
    { dir: join(agyCliDir, "rules"), prefix: "antigravity-cli/rules" },
    { dir: join(agyCliDir, "builtin", "rules"), prefix: "antigravity-cli/builtin/rules" },
  ]) {
    for (const fullPath of await collectMarkdownFilesRecursive(subRulesBase.dir)) {
      const rel = toPosixRel(subRulesBase.dir, fullPath);
      discovered.push({
        fullPath,
        label: `plugin:${subRulesBase.prefix}/${rel}`,
        scope: "plugin_rule",
        platform: "agy",
        kind: "rule",
        shadowKey: `rules/${rel}`,
      });
    }
  }
  const agyCliPluginsDir = join(agyCliDir, "plugins");
  for (const pluginName of await listDirEntries(agyCliPluginsDir)) {
    const pluginRulesDir = join(agyCliPluginsDir, pluginName, "rules");
    for (const fullPath of await collectMarkdownFilesRecursive(pluginRulesDir)) {
      const rel = toPosixRel(pluginRulesDir, fullPath);
      discovered.push({
        fullPath,
        label: `plugin:${pluginName}/rules/${rel}`,
        scope: "plugin_rule",
        platform: "agy",
        kind: "rule",
        shadowKey: `plugin:${pluginName}/rules/${rel}`,
      });
    }
  }

  // 3. Global skills (AGY, shared ~/.agents, Claude Code, Codex)
  for (const pluginName of await listDirEntries(globalPluginsDir)) {
    const pluginSkillsDir = join(globalPluginsDir, pluginName, "skills");
    for (const skillDirName of await listDirEntries(pluginSkillsDir)) {
      const skillMd = join(pluginSkillsDir, skillDirName, "SKILL.md");
      if (await isRegularFile(skillMd)) {
        discovered.push({
          fullPath: skillMd,
          label: `skill:${pluginName}/${skillDirName}`,
          scope: "global_skill",
          platform: "agy",
          kind: "skill",
        });
      }
    }
  }
  const builtinSkillsDir = join(agyCliDir, "builtin", "skills");
  for (const skillDirName of await listDirEntries(builtinSkillsDir)) {
    const skillMd = join(builtinSkillsDir, skillDirName, "SKILL.md");
    if (await isRegularFile(skillMd)) {
      discovered.push({
        fullPath: skillMd,
        label: `skill:builtin/${skillDirName}`,
        scope: "global_skill",
        platform: "agy",
        kind: "skill",
      });
    }
  }
  const agentsGlobalSkillsDir = join(agentsDir, "skills");
  for (const skillDirName of await listDirEntries(agentsGlobalSkillsDir)) {
    const skillMd = join(agentsGlobalSkillsDir, skillDirName, "SKILL.md");
    if (await isRegularFile(skillMd)) {
      discovered.push({
        fullPath: skillMd,
        label: `skill:${skillDirName}`,
        scope: "global_skill",
        platform: "shared",
        kind: "skill",
      });
    }
  }
  const claudeGlobalSkillsDir = join(claudeDir, "skills");
  for (const skillDirName of await listDirEntries(claudeGlobalSkillsDir)) {
    const skillMd = join(claudeGlobalSkillsDir, skillDirName, "SKILL.md");
    if (await isRegularFile(skillMd)) {
      discovered.push({
        fullPath: skillMd,
        label: `claude-skill:${skillDirName}`,
        scope: "global_skill",
        platform: "claude-code",
        kind: "skill",
      });
    }
  }
  const codexGlobalSkillsDir = join(codexDir, "skills");
  for (const skillDirName of await listDirEntries(codexGlobalSkillsDir)) {
    const skillMd = join(codexGlobalSkillsDir, skillDirName, "SKILL.md");
    if (await isRegularFile(skillMd)) {
      discovered.push({
        fullPath: skillMd,
        label: `codex-skill:${skillDirName}`,
        scope: "global_skill",
        platform: "codex",
        kind: "skill",
      });
    }
  }

  // 4. Project rules (AGY, shared AGENTS.md, Claude Code, Cursor/Windsurf)
  const geminiProjectFile = join(cwd, "GEMINI.md");
  if (await isRegularFile(geminiProjectFile)) {
    discovered.push({
      fullPath: geminiProjectFile,
      label: "project:GEMINI.md",
      scope: "project_rule",
      platform: "agy",
      kind: "rule",
    });
  }
  const agentsProjectFile = join(cwd, "AGENTS.md");
  if (await isRegularFile(agentsProjectFile)) {
    discovered.push({
      fullPath: agentsProjectFile,
      label: "project:AGENTS.md",
      scope: "project_rule",
      platform: "shared",
      kind: "rule",
    });
  }
  const projectRulesDir = join(cwd, ".agent", "rules");
  for (const fullPath of await collectMarkdownFilesRecursive(projectRulesDir)) {
    const rel = toPosixRel(projectRulesDir, fullPath);
    discovered.push({
      fullPath,
      label: `project:.agent/rules/${rel}`,
      scope: "project_rule",
      platform: "agy",
      kind: "rule",
      shadowKey: `rules/${rel}`,
    });
  }
  const projectPluginsDir = join(cwd, ".agent", "plugins");
  for (const pluginName of await listDirEntries(projectPluginsDir)) {
    const pluginRulesDir = join(projectPluginsDir, pluginName, "rules");
    for (const fullPath of await collectMarkdownFilesRecursive(pluginRulesDir)) {
      const rel = toPosixRel(pluginRulesDir, fullPath);
      discovered.push({
        fullPath,
        label: `project:.agent/plugins/${pluginName}/rules/${rel}`,
        scope: "project_rule",
        platform: "agy",
        kind: "rule",
        shadowKey: `plugin:${pluginName}/rules/${rel}`,
      });
    }
  }

  // 4b. Claude Code project rules
  for (const claudeProj of [
    { path: join(cwd, "CLAUDE.md"), label: "project:CLAUDE.md" },
    { path: join(cwd, ".claude", "CLAUDE.md"), label: "project:.claude/CLAUDE.md" },
  ]) {
    if (await isRegularFile(claudeProj.path)) {
      discovered.push({
        fullPath: claudeProj.path,
        label: claudeProj.label,
        scope: "project_rule",
        platform: "claude-code",
        kind: "rule",
      });
    }
  }
  const claudeProjectRulesDir = join(cwd, ".claude", "rules");
  for (const fullPath of await collectMarkdownFilesRecursive(claudeProjectRulesDir)) {
    const rel = toPosixRel(claudeProjectRulesDir, fullPath);
    discovered.push({
      fullPath,
      label: `project:.claude/rules/${rel}`,
      scope: "project_rule",
      platform: "claude-code",
      kind: "rule",
      shadowKey: `rules/${rel}`,
    });
  }

  // 4c. Cursor/Windsurf project rules
  for (const cursorRootFile of [
    { path: join(cwd, ".cursorrules"), label: "cursor:.cursorrules" },
    { path: join(cwd, ".windsurfrules"), label: "cursor:.windsurfrules" },
  ]) {
    if (await isRegularFile(cursorRootFile.path)) {
      discovered.push({
        fullPath: cursorRootFile.path,
        label: cursorRootFile.label,
        scope: "project_rule",
        platform: "cursor",
        kind: "rule",
      });
    }
  }
  const cursorProjectRulesDir = join(cwd, ".cursor", "rules");
  for (const fullPath of await collectMarkdownFilesRecursive(cursorProjectRulesDir, [".mdc", ".md"])) {
    const rel = toPosixRel(cursorProjectRulesDir, fullPath);
    discovered.push({
      fullPath,
      label: `cursor:.cursor/rules/${rel}`,
      scope: "project_rule",
      platform: "cursor",
      kind: "rule",
      shadowKey: `rules/${rel}`,
    });
  }

  // 5. Project skills
  for (const skillsRoot of [
    { dir: join(cwd, ".agent", "skills"), platform: "agy" as const, prefix: "project-skill" },
    { dir: join(cwd, ".agents", "skills"), platform: "shared" as const, prefix: "project-skill" },
    { dir: join(cwd, ".claude", "skills"), platform: "claude-code" as const, prefix: "project-claude-skill" },
  ]) {
    for (const skillDirName of await listDirEntries(skillsRoot.dir)) {
      const skillMd = join(skillsRoot.dir, skillDirName, "SKILL.md");
      if (await isRegularFile(skillMd)) {
        discovered.push({
          fullPath: skillMd,
          label: `${skillsRoot.prefix}:${skillDirName}`,
          scope: "project_skill",
          platform: skillsRoot.platform,
          kind: "skill",
        });
      }
    }
  }

  return discovered;
}

function extractNormalizedSubstantialLines(content: string): {
  lines: Set<string>;
  rawNormalizedHash: string;
} {
  const lines = new Set<string>();
  const normalizedAll: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const norm = rawLine.trim().replace(/\s+/g, " ").toLowerCase();
    if (!norm) continue;
    normalizedAll.push(norm);
    // Ignore short headings/separators to prevent false-positive overlaps on boilerplate
    if (norm.length >= 24 && !/^#{1,6}\s/.test(norm) && !/^[-*_]{3,}$/.test(norm)) {
      lines.add(norm);
    }
  }
  return {
    lines,
    rawNormalizedHash: normalizedAll.join("\n"),
  };
}

function detectRuleShadowsAndDuplicates(
  parsedRules: ParsedRuleFile[],
): RuleShadowDuplicate[] {
  const duplicates: RuleShadowDuplicate[] = [];
  const seenPairs = new Set<string>();

  for (let i = 0; i < parsedRules.length; i++) {
    for (let j = i + 1; j < parsedRules.length; j++) {
      const a = parsedRules[i]!;
      const b = parsedRules[j]!;
      const pairKey = [a.item.label, b.item.label].sort().join("::");
      if (seenPairs.has(pairKey)) continue;

      // 1. Check shadowKey match (same plugin rule or same named rule across scopes)
      if (a.item.shadow_key && b.item.shadow_key && a.item.shadow_key === b.item.shadow_key) {
        const matchType = a.item.shadow_key.startsWith("plugin:")
          ? "plugin_shadow"
          : "name_collision";
        const overlapPct = computeLineOverlapPct(a, b);
        seenPairs.add(pairKey);
        duplicates.push({
          primary_label: a.item.label,
          duplicate_label: b.item.label,
          match_type: matchType,
          overlap_pct: overlapPct,
        });
        continue;
      }

      // 2. Check normalized line/content overlap
      const overlapPct = computeLineOverlapPct(a, b);
      const minLines = Math.min(a.normalizedLines.size, b.normalizedLines.size);
      const exactMatch =
        a.rawNormalizedHash.length >= 40 && a.rawNormalizedHash === b.rawNormalizedHash;
      if (exactMatch || (minLines >= 3 && overlapPct >= 50)) {
        seenPairs.add(pairKey);
        duplicates.push({
          primary_label: a.item.label,
          duplicate_label: b.item.label,
          match_type: "content_overlap",
          overlap_pct: exactMatch ? 100 : overlapPct,
        });
      }
    }
  }

  return duplicates;
}

function computeLineOverlapPct(a: ParsedRuleFile, b: ParsedRuleFile): number {
  if (
    a.rawNormalizedHash.length > 0 &&
    a.rawNormalizedHash === b.rawNormalizedHash
  ) {
    return 100;
  }
  if (a.normalizedLines.size === 0 || b.normalizedLines.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const line of a.normalizedLines) {
    if (b.normalizedLines.has(line)) {
      shared += 1;
    }
  }
  const denom = Math.min(a.normalizedLines.size, b.normalizedLines.size);
  return denom === 0 ? 0 : Math.round((shared / denom) * 100);
}

export async function analyzeRulesAndSkillsHygiene(
  options?: RulesHygieneOptions,
): Promise<RulesAndSkillsAuditReport> {
  const cwd = options?.cwd ?? process.cwd();
  const homeDir = options?.homeDir ?? homedir();
  const geminiDir = options?.geminiDir ?? join(homeDir, ".gemini");
  const agentsDir = options?.agentsDir ?? join(homeDir, ".agents");
  const claudeDir = options?.claudeDir ?? join(homeDir, ".claude");
  const codexDir = options?.codexDir ?? join(homeDir, ".codex");
  const cursorDir = options?.cursorDir ?? join(homeDir, ".cursor");
  const locale: SupportedLocale = options?.locale ?? "en";
  const topN = options?.topN ?? 5;

  const discovered = await discoverRulesAndSkills({
    cwd,
    geminiDir,
    agentsDir,
    claudeDir,
    codexDir,
    cursorDir,
  });
  const seenRealPaths = new Set<string>();
  let deduplicatedSymlinks = 0;

  const parsedRules: ParsedRuleFile[] = [];
  const ruleSectionDocs: RuleSectionDocument[] = [];
  const allItems: AuditedRuleOrSkillItem[] = [];
  const oversizeSkills: OversizeSkillFinding[] = [];

  let rulesBytes = 0;
  let rulesTokens = 0;
  let skillFrontmatterBytes = 0;
  let skillFrontmatterTokens = 0;
  let skillBodyBytes = 0;
  let skillBodyTokens = 0;
  let ruleFiles = 0;
  let skillFiles = 0;

  for (const candidate of discovered) {
    let real: string;
    try {
      real = await realpath(candidate.fullPath);
    } catch {
      continue;
    }
    if (seenRealPaths.has(real)) {
      deduplicatedSymlinks += 1;
      continue;
    }
    seenRealPaths.add(real);

    let content: string;
    try {
      content = await readFile(real, "utf8");
    } catch {
      continue;
    }

    if (candidate.kind === "rule") {
      const est = estimateTokens(content);
      ruleFiles += 1;
      rulesBytes += est.bytes;
      rulesTokens += est.tokens;

      const item: AuditedRuleOrSkillItem = {
        label: candidate.label,
        scope: candidate.scope,
        platform: candidate.platform,
        kind: "rule",
        bytes: est.bytes,
        resident_tokens: est.tokens,
        ...(candidate.shadowKey ? { shadow_key: candidate.shadowKey } : {}),
      };
      allItems.push(item);

      const { lines, rawNormalizedHash } = extractNormalizedSubstantialLines(content);
      parsedRules.push({
        item,
        normalizedLines: lines,
        rawNormalizedHash,
      });
      ruleSectionDocs.push({ label: candidate.label, content });
    } else {
      const parsed = splitSkillFrontmatter(content);
      const fmEst = estimateTokens(parsed.frontmatter);
      const bodyEst = estimateTokens(parsed.body);
      skillFiles += 1;
      skillFrontmatterBytes += fmEst.bytes;
      skillFrontmatterTokens += fmEst.tokens;
      skillBodyBytes += bodyEst.bytes;
      skillBodyTokens += bodyEst.tokens;

      const safeLabel =
        candidate.label ||
        (parsed.skillName ? `skill:${parsed.skillName}` : `skill:${basename(real)}`);

      const item: AuditedRuleOrSkillItem = {
        label: safeLabel,
        scope: candidate.scope,
        platform: candidate.platform,
        kind: "skill",
        bytes: fmEst.bytes + bodyEst.bytes,
        resident_tokens: fmEst.tokens,
        frontmatter_bytes: fmEst.bytes,
        frontmatter_tokens: fmEst.tokens,
        body_bytes: bodyEst.bytes,
        body_tokens: bodyEst.tokens,
      };
      allItems.push(item);

      if (bodyEst.bytes >= SKILL_BODY_WARN_BYTES) {
        const isCritical = bodyEst.bytes >= SKILL_BODY_CRITICAL_BYTES;
        oversizeSkills.push({
          label: safeLabel,
          scope: candidate.scope as "global_skill" | "project_skill",
          body_bytes: bodyEst.bytes,
          body_kb: Math.round((bodyEst.bytes / 1024) * 10) / 10,
          body_tokens: bodyEst.tokens,
          severity: isCritical ? "error" : "warn",
        });
      }
    }
  }

  const residentBytes = rulesBytes + skillFrontmatterBytes;
  const residentTokens = rulesTokens + skillFrontmatterTokens;
  const shadowDuplicates = detectRuleShadowsAndDuplicates(parsedRules);

  const topResidentItems = [...allItems]
    .sort((a, b) => b.resident_tokens - a.resident_tokens || b.bytes - a.bytes)
    .slice(0, topN);

  oversizeSkills.sort((a, b) => b.body_bytes - a.body_bytes);

  const checks: RulesHygieneCheckSummary[] = [];
  const recommendations: string[] = [];
  const isZh = locale === "zh";

  // Check 1: rules_bloat
  const rulesSeverity: AuditSeverity =
    residentTokens >= RULES_BLOAT_CRITICAL_TOKENS
      ? "error"
      : residentTokens >= RULES_BLOAT_WARN_TOKENS
        ? "warn"
        : "ok";
  checks.push({
    id: "rules_bloat",
    severity: rulesSeverity,
    title: isZh
      ? rulesSeverity === "ok"
        ? `常驻规则与 Skill 元数据体积健康 (~${residentTokens.toLocaleString()} tokens)`
        : `常驻规则与 Skill 元数据膨胀 (~${residentTokens.toLocaleString()} tokens, ${rulesSeverity === "error" ? "严重" : "偏高"})`
      : rulesSeverity === "ok"
        ? `Resident rules & skill frontmatter healthy (~${residentTokens.toLocaleString()} tokens)`
        : `Resident rules & skill frontmatter bloat (~${residentTokens.toLocaleString()} tokens, ${rulesSeverity === "error" ? "critical" : "elevated"})`,
    detail: isZh
      ? `规则 ${ruleFiles} 个 (~${rulesTokens.toLocaleString()} tokens) + Skill Frontmatter ${skillFiles} 个 (~${skillFrontmatterTokens.toLocaleString()} tokens)，每轮对话均会常驻注入上下文。`
      : `Rules: ${ruleFiles} file(s) (~${rulesTokens.toLocaleString()} tokens) + Skill frontmatter: ${skillFiles} skill(s) (~${skillFrontmatterTokens.toLocaleString()} tokens) injected on every turn.`,
    ...(rulesSeverity !== "ok"
      ? {
          fix_hint: isZh
            ? `将常驻规则总开销控制在 ${RULES_BLOAT_WARN_TOKENS.toLocaleString()} tokens 以下；把低频领域规范下沉到按需加载的 SKILL.md 正文或 references/。`
            : `Keep total resident rules + skill frontmatter under ${RULES_BLOAT_WARN_TOKENS.toLocaleString()} tokens; move domain-specific instructions into on-demand SKILL.md bodies or references/.`,
        }
      : {}),
  });
  if (rulesSeverity !== "ok") {
    recommendations.push(
      isZh
        ? `精简 Top 常驻规则文件（当前 ${residentTokens.toLocaleString()} tokens），优先将长篇 SOP 迁移至按需触发的 Skill。`
        : `Slim down top resident rule files (currently ${residentTokens.toLocaleString()} tokens) by moving long SOPs into on-demand Skills.`,
    );
  }

  // Check 2: skill_frontmatter_bloat
  const fmBloat =
    skillFrontmatterTokens >= SKILL_FRONTMATTER_WARN_TOKENS || skillFiles > SKILL_COUNT_WARN;
  checks.push({
    id: "skill_frontmatter_bloat",
    severity: fmBloat ? "warn" : "ok",
    title: isZh
      ? fmBloat
        ? `Skill Frontmatter 常驻开销偏高 (${skillFiles} 个 Skill, ~${skillFrontmatterTokens.toLocaleString()} tokens)`
        : `Skill Frontmatter 常驻开销健康 (${skillFiles} 个 Skill, ~${skillFrontmatterTokens.toLocaleString()} tokens)`
      : fmBloat
        ? `Skill frontmatter overhead elevated (${skillFiles} skills, ~${skillFrontmatterTokens.toLocaleString()} tokens)`
        : `Skill frontmatter overhead healthy (${skillFiles} skills, ~${skillFrontmatterTokens.toLocaleString()} tokens)`,
    detail: isZh
      ? `所有 SKILL.md 的 YAML Frontmatter (name/description) 每轮都会注入系统提示词；阈值: <${SKILL_FRONTMATTER_WARN_TOKENS.toLocaleString()} tokens 且 <=${SKILL_COUNT_WARN} 个 Skill。`
      : `YAML frontmatter (name/description) of every SKILL.md is resident per turn; thresholds: <${SKILL_FRONTMATTER_WARN_TOKENS.toLocaleString()} tokens and <=${SKILL_COUNT_WARN} skills.`,
    ...(fmBloat
      ? {
          fix_hint: isZh
            ? "精简 SKILL.md 的 description 字段（控制在 1-2 句触发条件），并禁用或归档长期不用的全局/插件 Skill。"
            : "Tighten SKILL.md frontmatter descriptions to 1-2 trigger sentences and disable unused global/plugin skills.",
        }
      : {}),
  });
  if (fmBloat) {
    recommendations.push(
      isZh
        ? `压缩 ${skillFiles} 个 Skill 的 Frontmatter 描述长度，或停用非必需插件 Skill。`
        : `Trim frontmatter descriptions across ${skillFiles} skills or disable unused plugin skills.`,
    );
  }

  // Check 3: rule_shadow_duplicate
  const hasShadow = shadowDuplicates.length > 0;
  const shadowPreview = shadowDuplicates
    .slice(0, 3)
    .map((d) => `${d.primary_label} <-> ${d.duplicate_label} (${d.match_type}, ${d.overlap_pct}%)`)
    .join("; ");
  checks.push({
    id: "rule_shadow_duplicate",
    severity: hasShadow ? "warn" : "ok",
    title: isZh
      ? hasShadow
        ? `检测到 ${shadowDuplicates.length} 组跨作用域重复或影子规则`
        : "未检测到跨作用域重复或影子规则"
      : hasShadow
        ? `Detected ${shadowDuplicates.length} duplicate or shadowed rule pair(s)`
        : "No duplicate or shadowed rules detected across scopes",
    detail: isZh
      ? hasShadow
        ? `发现重复加载或高重合规则: ${shadowPreview}`
        : "全局用户规则、插件规则与项目规则之间无显著重复。"
      : hasShadow
        ? `Overlapping/shadowed rules found: ${shadowPreview}`
        : "No significant overlap or shadowing across global, plugin, and project rules.",
    ...(hasShadow
      ? {
          fix_hint: isZh
            ? "清理全局与项目级重复挂载的同名插件规则或复制粘贴片段，保留单一权威来源（Single Source of Truth）。"
            : "Remove duplicated plugin/workspace rule copies and keep a single source of truth.",
        }
      : {}),
  });
  if (hasShadow) {
    recommendations.push(
      isZh
        ? `合并或移除 ${shadowDuplicates.length} 组重复/影子规则，避免同一规范被双重注入。`
        : `Deduplicate ${shadowDuplicates.length} shadowed/overlapping rule pair(s) to eliminate double injection.`,
    );
  }

  // Check 4: skill_body_oversize
  const hasOversizeSkill = oversizeSkills.length > 0;
  const maxSkillSeverity: AuditSeverity = oversizeSkills.some((s) => s.severity === "error")
    ? "error"
    : hasOversizeSkill
      ? "warn"
      : "ok";
  const oversizePreview = oversizeSkills
    .slice(0, 3)
    .map((s) => `${s.label} (${s.body_kb} KB)`)
    .join(", ");
  checks.push({
    id: "skill_body_oversize",
    severity: maxSkillSeverity,
    title: isZh
      ? hasOversizeSkill
        ? `发现 ${oversizeSkills.length} 个超大 Skill 正文 (>=20 KB)`
        : "所有 Skill 正文体积均在合理范围内 (<20 KB)"
      : hasOversizeSkill
        ? `${oversizeSkills.length} oversized SKILL.md body file(s) (>=20 KB)`
        : "All SKILL.md bodies are compact (<20 KB)",
    detail: isZh
      ? hasOversizeSkill
        ? `按需加载时将一次性注入大块文本: ${oversizePreview}`
        : "按需触发的 Skill 正文保持轻量化。"
      : hasOversizeSkill
        ? `Large on-demand payloads detected: ${oversizePreview}`
        : "On-demand skill bodies are well-scoped.",
    ...(hasOversizeSkill
      ? {
          fix_hint: isZh
            ? "采用渐进式披露（Progressive Disclosure）：将详尽参考手册拆分到 Skill 目录下的 references/*.md，SKILL.md 仅保留核心路由与工作流。"
            : "Apply progressive disclosure: split detailed manuals into `references/*.md` and keep SKILL.md focused on core workflow.",
        }
      : {}),
  });
  if (hasOversizeSkill) {
    recommendations.push(
      isZh
        ? `对超大 Skill（${oversizePreview}）实施渐进式披露拆分至 references/ 子目录。`
        : `Split oversized skill(s) (${oversizePreview}) into \`references/*.md\` using progressive disclosure.`,
    );
  }

  const sectionAudit = analyzeRuleSections(ruleSectionDocs, { locale });
  const sectionChecks = buildSectionAuditChecks(sectionAudit, locale);
  if (sectionChecks.length > 0) {
    checks.push(...sectionChecks);
  }

  return {
    locale,
    thresholds: {
      rules_bloat_warn_tokens: RULES_BLOAT_WARN_TOKENS,
      rules_bloat_critical_tokens: RULES_BLOAT_CRITICAL_TOKENS,
      skill_frontmatter_warn_tokens: SKILL_FRONTMATTER_WARN_TOKENS,
      skill_count_warn: SKILL_COUNT_WARN,
      skill_body_warn_bytes: SKILL_BODY_WARN_BYTES,
      skill_body_critical_bytes: SKILL_BODY_CRITICAL_BYTES,
    },
    totals: {
      rule_files: ruleFiles,
      skill_files: skillFiles,
      total_files: ruleFiles + skillFiles,
      deduplicated_symlinks: deduplicatedSymlinks,
      rules_bytes: rulesBytes,
      rules_tokens: rulesTokens,
      skill_frontmatter_bytes: skillFrontmatterBytes,
      skill_frontmatter_tokens: skillFrontmatterTokens,
      skill_body_bytes: skillBodyBytes,
      skill_body_tokens: skillBodyTokens,
      resident_bytes: residentBytes,
      resident_tokens: residentTokens,
    },
    checks,
    top_resident_items: topResidentItems,
    shadow_duplicates: shadowDuplicates,
    oversize_skills: oversizeSkills,
    ...(sectionAudit.section_duplicates.length > 0
      ? { section_duplicates: sectionAudit.section_duplicates }
      : {}),
    ...(sectionAudit.lazy_load_candidates.length > 0
      ? { lazy_load_candidates: sectionAudit.lazy_load_candidates }
      : {}),
    ...(sectionAudit.estimated_resident_savings_tokens > 0
      ? {
          estimated_resident_savings_tokens:
            sectionAudit.estimated_resident_savings_tokens,
        }
      : {}),
    recommendations,
  };
}
