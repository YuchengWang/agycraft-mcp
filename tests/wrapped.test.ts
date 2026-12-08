import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatWrappedReport, runWrapped } from "../src/cli/wrapped.js";

describe("wrapped stats card", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-wrapped-"));
  });

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("collects trace highlights and formats a shareable zh/en Wrapped card", async () => {
    const nowMs = Date.now();
    const traceFile = join(tempDir, "2026-12-08.jsonl");
    const rows = [
      JSON.stringify({
        ts: nowMs - 1000,
        stage: "hook_guard",
        is_interactive: false,
        guard_decision: "force_ask",
      }),
      JSON.stringify({
        ts: nowMs - 500,
        stage: "lifecycle_outcome",
        outcome: "compact_adopted",
        tokens_dropped: 128_000,
      }),
    ];
    await writeFile(traceFile, rows.join("\n"), "utf8");

    const report = await runWrapped({
      window: "7d",
      lang: "zh",
      traceDir: tempDir,
      nowMs,
    });
    expect(report.subagent_guard_blocks).toBe(1);
    expect(report.compact_adopted_count).toBe(1);
    expect(report.compact_tokens_dropped).toBe(128_000);

    const zhCard = formatWrappedReport(report);
    expect(zhCard).toContain("agycraft-mcp Wrapped (7d");
    expect(zhCard).toContain("1 次子代理熔断 | 1 次压缩 (-128K tok)");
    expect(zhCard).toContain("npx -y agycraft-mcp@latest wrapped");

    const enCard = formatWrappedReport({ ...report, locale: "en" });
    expect(enCard).toContain("agycraft-mcp Wrapped (7d · 100% Local)");
    expect(enCard).toContain("1 subagent blocks | 1 compacts (-128K tok)");
  });
});
