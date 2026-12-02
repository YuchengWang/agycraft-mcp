import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINIIGNORE_TEMPLATE } from "../src/cli/doctor.js";
import {
  extractIgnoreRules,
  formatIgnoreInitResult,
  runIgnoreInit,
} from "../src/cli/ignore-manage.js";

describe("ignore init CLI (runIgnoreInit / formatIgnoreInitResult)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-ignore-init-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("creates .geminiignore with full GEMINIIGNORE_TEMPLATE when file does not exist", async () => {
    const result = await runIgnoreInit({ dir: tempDir });
    const targetPath = join(tempDir, ".geminiignore");

    expect(result.ok).toBe(true);
    expect(result.status).toBe("created");
    expect(result.dry_run).toBe(false);
    expect(result.target_path).toBe(targetPath);
    expect(result.added_rules).toEqual(extractIgnoreRules(GEMINIIGNORE_TEMPLATE));
    expect(existsSync(targetPath)).toBe(true);

    const written = await readFile(targetPath, "utf8");
    expect(written).toBe(GEMINIIGNORE_TEMPLATE);
    expect(written.endsWith("\n")).toBe(true);
  });

  it("does not write to disk when dryRun is true (both create and update)", async () => {
    const targetPath = join(tempDir, ".geminiignore");

    const createDry = await runIgnoreInit({ dir: tempDir, dryRun: true });
    expect(createDry.ok).toBe(true);
    expect(createDry.status).toBe("created");
    expect(createDry.dry_run).toBe(true);
    expect(createDry.added_rules.length).toBeGreaterThan(0);
    expect(existsSync(targetPath)).toBe(false);

    const initialContent = "# Custom user ignore\nnode_modules/\nmy-secret-dir/\n";
    await writeFile(targetPath, initialContent, "utf8");

    const updateDry = await runIgnoreInit({ dir: tempDir, dryRun: true });
    expect(updateDry.ok).toBe(true);
    expect(updateDry.status).toBe("updated");
    expect(updateDry.dry_run).toBe(true);
    expect(updateDry.added_rules).not.toContain("node_modules/");
    expect(updateDry.added_rules).toContain("dist/");

    const afterContent = await readFile(targetPath, "utf8");
    expect(afterContent).toBe(initialContent);
  });

  it("is idempotent and returns status 'unchanged' when all template rules already exist", async () => {
    const targetPath = join(tempDir, ".geminiignore");
    await writeFile(targetPath, GEMINIIGNORE_TEMPLATE, "utf8");

    const result = await runIgnoreInit({ dir: tempDir });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("unchanged");
    expect(result.added_rules).toEqual([]);

    const afterContent = await readFile(targetPath, "utf8");
    expect(afterContent).toBe(GEMINIIGNORE_TEMPLATE);
  });

  it("appends only missing rules while preserving existing custom rules and comments", async () => {
    const targetPath = join(tempDir, ".geminiignore");
    const customContent = [
      "# Team specific rules",
      "node_modules/",
      "  dist/  ",
      "# Keep custom pattern",
      "*.custom-bak",
      "secrets/",
    ].join("\n"); // intentionally no trailing newline
    await writeFile(targetPath, customContent, "utf8");

    const result = await runIgnoreInit({ dir: tempDir });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("updated");
    expect(result.added_rules).not.toContain("node_modules/");
    expect(result.added_rules).not.toContain("dist/");
    expect(result.added_rules).toContain("build/");
    expect(result.added_rules).toContain(".git/");

    const updated = await readFile(targetPath, "utf8");
    expect(updated.startsWith(customContent)).toBe(true);
    expect(updated).toContain("# Team specific rules");
    expect(updated).toContain("# Keep custom pattern");
    expect(updated).toContain("*.custom-bak");
    expect(updated).toContain("secrets/");
    expect(updated).toContain("# Added by agycraft-mcp ignore init");
    expect(updated.endsWith("\n")).toBe(true);

    // Running a second time must be idempotent
    const secondRun = await runIgnoreInit({ dir: tempDir });
    expect(secondRun.ok).toBe(true);
    expect(secondRun.status).toBe("unchanged");
    expect(secondRun.added_rules).toEqual([]);
  });

  it("formats human-readable text and JSON output properly", async () => {
    const dryResult = await runIgnoreInit({ dir: tempDir, dryRun: true });
    const textOutput = formatIgnoreInitResult(dryResult);
    expect(textOutput).toContain("[dry-run] agycraft-mcp ignore init");
    expect(textOutput).toContain("status: created");
    expect(textOutput).toContain("+ node_modules/");

    const jsonOutput = formatIgnoreInitResult(dryResult, true);
    const parsed = JSON.parse(jsonOutput);
    expect(parsed.status).toBe("created");
    expect(parsed.dry_run).toBe(true);
    expect(parsed.ok).toBe(true);
  });
});
