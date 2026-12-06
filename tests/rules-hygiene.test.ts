import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeRulesAndSkillsHygiene,
  estimateTokens,
  splitSkillFrontmatter,
} from "../src/analyzers/rules-hygiene.js";
import { runDoctor, formatDoctorReport } from "../src/cli/doctor.js";

describe("Rules & Skills Hygiene Audit (v0.3.2)", () => {
  let rootDir: string;
  let homeDir: string;
  let geminiDir: string;
  let agentsDir: string;
  let cwdDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "agycraft-rules-hygiene-"));
    homeDir = join(rootDir, "home", "alice");
    geminiDir = join(homeDir, ".gemini");
    agentsDir = join(homeDir, ".agents");
    cwdDir = join(rootDir, "workspace", "secret-proj");
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("estimates CJK and ASCII tokens accurately instead of naive bytes/4", () => {
    const ascii = estimateTokens("a".repeat(400));
    expect(ascii.ascii_chars).toBe(400);
    expect(ascii.cjk_chars).toBe(0);
    expect(ascii.tokens).toBe(100);

    const cjk = estimateTokens("中".repeat(100));
    expect(cjk.bytes).toBe(300);
    expect(cjk.cjk_chars).toBe(100);
    expect(cjk.tokens).toBe(120);

    const mixed = estimateTokens("规则Rule".repeat(10));
    expect(mixed.cjk_chars).toBe(20);
    expect(mixed.ascii_chars).toBe(40);
    expect(mixed.tokens).toBe(Math.ceil(20 * 1.2 + 40 / 4));
  });

  it("splits SKILL.md YAML frontmatter from on-demand body", () => {
    const skillContent = [
      "---",
      "name: my-skill",
      "description: Use this skill when debugging TypeScript builds.",
      "---",
      "",
      "# Detailed Instructions",
      "Step 1: Run tsc.",
    ].join("\n");

    const parsed = splitSkillFrontmatter(skillContent);
    expect(parsed.skillName).toBe("my-skill");
    expect(parsed.frontmatter).toContain("description: Use this skill");
    expect(parsed.body).toContain("# Detailed Instructions");
    expect(parsed.body).not.toContain("description: Use this skill");

    const noFm = splitSkillFrontmatter("# Just markdown\nNo frontmatter here.");
    expect(noFm.frontmatter).toBe("");
    expect(noFm.body).toContain("# Just markdown");
  });

  it("discovers all scopes and deduplicates symlinks without double counting", async () => {
    // Global rules
    writeFileSync(join(geminiDir, "GEMINI.md"), "Global gemini rule.\n", "utf8");
    mkdirSync(join(geminiDir, "rules"), { recursive: true });
    writeFileSync(join(geminiDir, "rules", "style.md"), "Always use strict types.\n", "utf8");

    // Global plugin rule
    mkdirSync(join(geminiDir, "config", "plugins", "alpha", "rules"), { recursive: true });
    writeFileSync(
      join(geminiDir, "config", "plugins", "alpha", "rules", "AGENTS.md"),
      "Alpha plugin rule.\n",
      "utf8",
    );

    // Builtin skill & symlinked duplicate in ~/.agents/skills
    const builtinSkillDir = join(geminiDir, "antigravity-cli", "builtin", "skills", "shared-skill");
    mkdirSync(builtinSkillDir, { recursive: true });
    const skillFile = join(builtinSkillDir, "SKILL.md");
    writeFileSync(
      skillFile,
      "---\nname: shared-skill\ndescription: Shared skill.\n---\nBody content.\n",
      "utf8",
    );

    mkdirSync(join(agentsDir, "skills", "shared-skill-link"), { recursive: true });
    symlinkSync(
      skillFile,
      join(agentsDir, "skills", "shared-skill-link", "SKILL.md"),
    );

    // Project rules & skills
    writeFileSync(join(cwdDir, "AGENTS.md"), "Project agents rule.\n", "utf8");
    mkdirSync(join(cwdDir, ".agent", "rules"), { recursive: true });
    writeFileSync(join(cwdDir, ".agent", "rules", "local.md"), "Local rule.\n", "utf8");
    mkdirSync(join(cwdDir, ".agent", "skills", "proj-skill"), { recursive: true });
    writeFileSync(
      join(cwdDir, ".agent", "skills", "proj-skill", "SKILL.md"),
      "---\nname: proj-skill\ndescription: Project skill.\n---\nProj body.\n",
      "utf8",
    );

    const report = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
    });

    expect(report.totals.rule_files).toBe(5);
    expect(report.totals.skill_files).toBe(2);
    expect(report.totals.deduplicated_symlinks).toBe(1);
    expect(report.checks.every((c) => c.severity === "ok")).toBe(true);
  });

  it("flags rules_bloat (warn >= 8k, error >= 12k) and returns Top-5 anonymized items", async () => {
    // 36,000 ASCII chars = 9,000 tokens -> warn
    writeFileSync(join(cwdDir, "GEMINI.md"), "x".repeat(36_000), "utf8");
    const warnReport = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
      locale: "zh",
    });
    const warnCheck = warnReport.checks.find((c) => c.id === "rules_bloat");
    expect(warnCheck?.severity).toBe("warn");
    expect(warnReport.top_resident_items[0]?.label).toBe("project:GEMINI.md");
    expect(warnReport.recommendations.length).toBeGreaterThan(0);

    // Add another 16,000 ASCII chars (4,000 tokens) -> 13,000 tokens -> error
    writeFileSync(join(geminiDir, "AGENTS.md"), "y".repeat(16_000), "utf8");
    const critReport = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
      locale: "en",
    });
    const critCheck = critReport.checks.find((c) => c.id === "rules_bloat");
    expect(critCheck?.severity).toBe("error");
    expect(critReport.top_resident_items).toHaveLength(2);
  });

  it("flags skill_frontmatter_bloat when >15 skills or >=2500 frontmatter tokens", async () => {
    for (let i = 1; i <= 16; i++) {
      const sDir = join(agentsDir, "skills", `skill-${String(i).padStart(2, "0")}`);
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        join(sDir, "SKILL.md"),
        `---\nname: skill-${i}\ndescription: Trigger for task ${i}.\n---\nBody ${i}\n`,
        "utf8",
      );
    }

    const report = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
    });
    const fmCheck = report.checks.find((c) => c.id === "skill_frontmatter_bloat");
    expect(fmCheck?.severity).toBe("warn");
    expect(report.totals.skill_files).toBe(16);
    expect(report.top_resident_items.length).toBe(5);
  });

  it("flags rule_shadow_duplicate for plugin shadows and high content overlap", async () => {
    // 1. Plugin shadow: same plugin/rule in global & project
    mkdirSync(join(geminiDir, "config", "plugins", "fin-kb", "rules"), { recursive: true });
    mkdirSync(join(cwdDir, ".agent", "plugins", "fin-kb", "rules"), { recursive: true });
    writeFileSync(
      join(geminiDir, "config", "plugins", "fin-kb", "rules", "AGENTS.md"),
      "Use kb_query before cli_execute.\n",
      "utf8",
    );
    writeFileSync(
      join(cwdDir, ".agent", "plugins", "fin-kb", "rules", "AGENTS.md"),
      "Use kb_query before cli_execute.\n",
      "utf8",
    );

    // 2. Content overlap between two differently named rules
    const sharedLines = [
      "Always run typecheck and unit tests before committing any code.",
      "Never store raw user prompts or OAuth tokens in local log files.",
      "Use pathlib or node:path join instead of hardcoded path separators.",
      "Keep all diagnostic output strictly anonymized without home paths.",
    ].join("\n");
    writeFileSync(join(geminiDir, "GEMINI.md"), sharedLines, "utf8");
    writeFileSync(join(cwdDir, "AGENTS.md"), `${sharedLines}\nExtra project rule.\n`, "utf8");

    const report = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
    });
    const shadowCheck = report.checks.find((c) => c.id === "rule_shadow_duplicate");
    expect(shadowCheck?.severity).toBe("warn");
    expect(report.shadow_duplicates.some((d) => d.match_type === "plugin_shadow")).toBe(true);
    expect(report.shadow_duplicates.some((d) => d.match_type === "content_overlap")).toBe(true);
  });

  it("flags skill_body_oversize (>= 20 KB warn, >= 30 KB error)", async () => {
    const s1 = join(cwdDir, ".agent", "skills", "big-skill");
    const s2 = join(cwdDir, ".agent", "skills", "huge-skill");
    mkdirSync(s1, { recursive: true });
    mkdirSync(s2, { recursive: true });

    writeFileSync(
      join(s1, "SKILL.md"),
      `---\nname: big-skill\ndescription: Big.\n---\n${"b".repeat(21 * 1024)}`,
      "utf8",
    );
    writeFileSync(
      join(s2, "SKILL.md"),
      `---\nname: huge-skill\ndescription: Huge.\n---\n${"h".repeat(31 * 1024)}`,
      "utf8",
    );

    const report = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
    });
    const check = report.checks.find((c) => c.id === "skill_body_oversize");
    expect(check?.severity).toBe("error");
    expect(report.oversize_skills).toHaveLength(2);
    expect(report.oversize_skills[0]?.label).toBe("project-skill:huge-skill");
  });

  it("integrates with runDoctor and strictly redacts raw paths and rule contents", async () => {
    const secretRuleText = "SECRET_RULE_SNIPPET_DO_NOT_LEAK_XYZ_999";
    writeFileSync(join(cwdDir, "GEMINI.md"), `${secretRuleText}\n${"a".repeat(36_000)}`, "utf8");

    const doctorReport = await runDoctor({
      cwd: cwdDir,
      homeDir,
      mcpConfigPaths: [],
      settingsJsonPaths: [],
      skipBinaryChecks: true,
      env: {},
    });

    expect(doctorReport.rules_and_skills_audit).toBeDefined();
    const ids = doctorReport.checks.map((c) => c.id);
    expect(ids).toContain("rules_bloat");
    expect(ids).toContain("skill_frontmatter_bloat");
    expect(ids).toContain("rule_shadow_duplicate");
    expect(ids).toContain("skill_body_oversize");

    const formatted = formatDoctorReport(doctorReport);
    const jsonDump = JSON.stringify(doctorReport);

    for (const sensitive of [rootDir, homeDir, cwdDir, "secret-proj", secretRuleText]) {
      expect(formatted).not.toContain(sensitive);
      expect(jsonDump).not.toContain(sensitive);
    }
  });
});
