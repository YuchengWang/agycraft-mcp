import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeRuleSections,
  buildSectionAuditChecks,
} from "../src/analyzers/rules-section-audit.js";
import {
  analyzeRulesAndSkillsHygiene,
  estimateTokens,
} from "../src/analyzers/rules-hygiene.js";

describe("Rule Section & Lazy-Load Audit", () => {
  let rootDir: string;
  let homeDir: string;
  let geminiDir: string;
  let agentsDir: string;
  let cwdDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "agycraft-rule-sections-"));
    homeDir = join(rootDir, "home", "alice");
    geminiDir = join(homeDir, ".gemini");
    agentsDir = join(homeDir, ".agents");
    cwdDir = join(rootDir, "workspace", "demo");
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("returns empty findings and zero savings for empty document lists", () => {
    const result = analyzeRuleSections([]);
    expect(result.section_duplicates).toEqual([]);
    expect(result.lazy_load_candidates).toEqual([]);
    expect(result.estimated_resident_savings_tokens).toBe(0);
    expect(buildSectionAuditChecks(result, "en")).toEqual([]);
    expect(buildSectionAuditChecks(result, "zh")).toEqual([]);
  });

  it("ignores short, decorative, and non-duplicate rules without noise", () => {
    const result = analyzeRuleSections([
      { label: "global:GEMINI.md", content: "# Title\n---\nKeep code clean.\n" },
      { label: "project:AGENTS.md", content: "# Title\n---\nRun tests locally.\n" },
    ]);
    expect(result.section_duplicates).toEqual([]);
    expect(result.lazy_load_candidates).toEqual([]);
    expect(result.estimated_resident_savings_tokens).toBe(0);
    expect(buildSectionAuditChecks(result, "en")).toEqual([]);
  });

  it("detects cross-file duplicate Quick Schemas sections with redacted previews", () => {
    const sharedSchema = [
      "## Quick Schemas",
      "Tool payload schema requires token=sk-1234567890abcdefghijklmnop and path /home/alice/secret/config.json.",
      "Always validate all required fields before invoking remote execution endpoints or writing artifacts.",
    ].join("\n");

    const variantSchema = [
      "## Quick Schemas",
      "tool payload schema requires token=sk-1234567890abcdefghijklmnop and path /home/alice/secret/config.json!",
      "always validate all required fields before invoking remote execution endpoints or writing artifacts",
    ].join("\n");

    const result = analyzeRuleSections([
      { label: "plugin:alpha/AGENTS.md", content: `# Alpha\n\n${sharedSchema}\n` },
      { label: "project:AGENTS.md", content: `# Project\n\n${variantSchema}\n` },
    ]);

    expect(result.section_duplicates).toHaveLength(1);
    const dup = result.section_duplicates[0]!;
    expect(dup.primary_label).toBe("plugin:alpha/AGENTS.md");
    expect(dup.duplicate_label).toBe("project:AGENTS.md");
    expect(dup.heading).toBe("Quick Schemas");
    expect(dup.similarity_pct).toBeGreaterThanOrEqual(80);
    expect(dup.estimated_duplicate_tokens).toBeGreaterThan(0);
    expect(dup.snippet_preview.length).toBeLessThanOrEqual(80);
    expect(dup.snippet_preview).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(dup.snippet_preview).not.toContain("/home/alice/secret");
    expect(result.estimated_resident_savings_tokens).toBeGreaterThan(0);
  });

  it("detects duplicate paragraphs pasted inside otherwise distinct sections", () => {
    const sharedBlock = [
      "Every mutation must pass through the central repository service with strict validation.",
      "Never bypass audit hooks, never mutate metadata files directly, and verify invariants before exit.",
    ].join("\n");

    const result = analyzeRuleSections([
      {
        label: "global:GEMINI.md",
        content: [
          "## Global Workflow",
          "Start by inspecting git status and reading only the target line range before editing.",
          "",
          sharedBlock,
          "",
          "Prefer batched read operations to minimize remote check latency in long coding sessions.",
        ].join("\n"),
      },
      {
        label: "project:AGENTS.md",
        content: [
          "## Project Constraints",
          "Deployments always target the staging environment first and require automated smoke checks.",
          "",
          sharedBlock,
          "",
          "Keep domain modules decoupled and never import private underscore symbols across packages.",
        ].join("\n"),
      },
    ]);

    expect(result.section_duplicates).toHaveLength(1);
    expect(result.section_duplicates[0]?.similarity_pct).toBe(100);
  });

  it("ignores duplicates within the same file", () => {
    const block = [
      "Repeated paragraph inside the exact same rule file should not be reported as cross-file duplicate.",
      "This ensures single-file style repetition does not produce noisy cross-file duplicate findings.",
    ].join("\n");

    const result = analyzeRuleSections([
      { label: "project:AGENTS.md", content: `## Section A\n${block}\n\n## Section B\n${block}\n` },
    ]);
    expect(result.section_duplicates).toEqual([]);
  });

  it("detects large fenced code blocks, large markdown tables, and long reference sections", () => {
    const codeLines = Array.from(
      { length: 18 },
      (_, idx) => `export const step${idx} = () => ({ id: ${idx}, status: "ok" });`,
    ).join("\n");

    const tableRows = Array.from(
      { length: 11 },
      (_, idx) =>
        `| command_name_${idx} | Executes specialized workflow step number ${idx} with strict audit checks |`,
    ).join("\n");

    const longTroubleshootingBody = Array.from(
      { length: 12 },
      (_, idx) =>
        `Step ${idx + 1}: When diagnosing intermittent build failures in workspace module ${idx + 1}, inspect compiler logs, clear stale caches, verify dependency lockfiles, and re-run the targeted test suite with verbose output enabled.`,
    ).join("\n\n");

    const result = analyzeRuleSections([
      {
        label: "project:AGENTS.md",
        content: [
          "## Setup",
          "```ts",
          codeLines,
          "```",
          "",
          "## Command Matrix",
          "| Command | Description |",
          "| --- | --- |",
          tableRows,
          "",
          "## Troubleshooting Playbook",
          longTroubleshootingBody,
        ].join("\n"),
      },
    ]);

    const reasons = new Set(result.lazy_load_candidates.map((c) => c.reason));
    expect(reasons.has("large_code_block")).toBe(true);
    expect(reasons.has("large_table")).toBe(true);
    expect(reasons.has("long_reference_section")).toBe(true);
  });

  it("does not double-count overlapping ranges in estimated_resident_savings_tokens", () => {
    const codeLines = Array.from(
      { length: 20 },
      (_, idx) => `const entry_${idx} = "diagnostic payload entry value ${idx} for troubleshooting";`,
    ).join("\n");

    const docContent = [
      "## Troubleshooting Reference",
      "Read this detailed reference whenever the integration check fails unexpectedly.",
      "",
      "```ts",
      codeLines,
      "```",
      "",
      "Additional diagnostic notes repeated across multiple environments for complete incident triage coverage.",
      "Always capture stdout, stderr, timestamps, and environment metadata before escalating the issue.",
      "Ensure any temporary logs are cleaned up and redacted before attaching them to issue reports.",
    ].join("\n");

    const result = analyzeRuleSections([
      { label: "plugin:alpha/AGENTS.md", content: docContent },
      { label: "project:AGENTS.md", content: docContent },
    ]);

    const singleDocTokens = estimateTokens(docContent).tokens;
    // Savings from deduplicating project copy + offloading plugin copy must never exceed total tokens of both docs
    expect(result.lazy_load_candidates.length).toBeGreaterThanOrEqual(2);
    expect(result.section_duplicates.length).toBe(1);
    expect(result.estimated_resident_savings_tokens).toBeLessThanOrEqual(singleDocTokens * 2);
    expect(result.estimated_resident_savings_tokens).toBeGreaterThan(0);

    // Specifically verify single-file overlapping code block + long reference section is bounded by doc tokens
    const singleFile = analyzeRuleSections([
      { label: "project:AGENTS.md", content: docContent },
    ]);
    expect(singleFile.estimated_resident_savings_tokens).toBeLessThanOrEqual(singleDocTokens);
  });

  it("emits localized en and zh check summaries only when findings exist", () => {
    const shared = [
      "## 排障参考手册",
      "当流水线执行失败时，请先检查本地配置文件权限、网络代理连通性与依赖版本锁文件一致性。",
      "若问题仍然复现，请保存精简脱敏后的诊断日志并联系模块负责人协助排查定位根因。",
    ].join("\n");

    const result = analyzeRuleSections(
      [
        { label: "global:GEMINI.md", content: shared },
        { label: "project:AGENTS.md", content: shared },
      ],
      { locale: "zh", minLongSectionTokens: 20 },
    );

    const zhChecks = buildSectionAuditChecks(result, "zh");
    expect(zhChecks.some((c) => c.id === "rule_section_duplicate")).toBe(true);
    expect(zhChecks.some((c) => c.id === "rule_lazy_load_candidate")).toBe(true);
    expect(zhChecks.find((c) => c.id === "rule_section_duplicate")?.title).toContain("跨文件重复");

    const enChecks = buildSectionAuditChecks(result, "en");
    expect(enChecks.find((c) => c.id === "rule_section_duplicate")?.title).toContain("cross-file duplicate");
    expect(enChecks.find((c) => c.id === "rule_lazy_load_candidate")?.severity).toBe("warn");
  });

  it("integrates seamlessly with analyzeRulesAndSkillsHygiene", async () => {
    const sharedSection = [
      "## Quick Schemas",
      "Always pass explicit cwd, timeout, and structured JSON payloads when invoking batch tools.",
      "Do not emit raw secrets, credentials, or unredacted user paths into audit logs or summaries.",
    ].join("\n");

    const bigCodeBlock = Array.from(
      { length: 16 },
      (_, i) => `const ruleItem${i} = { key: "k${i}", value: "v${i}", active: true };`,
    ).join("\n");

    mkdirSync(join(geminiDir, "config", "plugins", "alpha", "rules"), { recursive: true });
    writeFileSync(
      join(geminiDir, "config", "plugins", "alpha", "rules", "AGENTS.md"),
      `# Alpha Rules\n\n${sharedSection}\n`,
      "utf8",
    );
    writeFileSync(
      join(cwdDir, "AGENTS.md"),
      `# Project Rules\n\n${sharedSection}\n\n## Examples\n\`\`\`ts\n${bigCodeBlock}\n\`\`\`\n`,
      "utf8",
    );

    const report = await analyzeRulesAndSkillsHygiene({
      cwd: cwdDir,
      homeDir,
      geminiDir,
      agentsDir,
      locale: "en",
    });

    expect(report.section_duplicates?.length).toBeGreaterThanOrEqual(1);
    expect(report.lazy_load_candidates?.length).toBeGreaterThanOrEqual(1);
    expect(report.estimated_resident_savings_tokens).toBeGreaterThan(0);
    expect(report.checks.some((c) => c.id === "rule_section_duplicate")).toBe(true);
    expect(report.checks.some((c) => c.id === "rule_lazy_load_candidate")).toBe(true);
  });

  it("redacts ~/..., forward-slash Windows paths, and headings in audit outputs", () => {
    const heading = "## Schema for ~/private/keys.env and C:/Users/bob/secret.json";
    const body = [
      heading,
      "Always inspect ~/private/tokens.txt and C:/Users/bob/repo/config.yaml before deploying.",
      "Do not emit raw credentials, tokens, or unredacted absolute paths in logs or summaries.",
    ].join("\n");

    const result = analyzeRuleSections([
      { label: "a.md", content: body },
      { label: "b.md", content: body },
    ]);

    expect(result.section_duplicates).toHaveLength(1);
    const dup = result.section_duplicates[0]!;
    expect(dup.heading).not.toContain("~/private");
    expect(dup.heading).not.toContain("C:/Users/bob");
    expect(dup.snippet_preview).not.toContain("~/private");
    expect(dup.snippet_preview).not.toContain("C:/Users/bob");
  });
});
