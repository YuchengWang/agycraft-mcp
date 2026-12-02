import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  localizeDiagnosisEntry,
  localizeModelEntry,
  localizeSnapshotText,
  resolveLocale,
} from "../src/i18n.js";
import { createAgycraftServer } from "../src/server.js";
import { SnapshotClient } from "../src/remote/snapshot-client.js";
import { appendUsageRecord, resetSaltCache } from "../src/collectors/agy-hook.js";

const CJK_RE = /[\u4e00-\u9fff]/;

describe("i18n locale resolution & localization helpers", () => {
  it("resolves locale with priority: explicit lang > AGYCRAFT_LANG > LC_ALL/LANG > en", () => {
    expect(
      resolveLocale("zh", { AGYCRAFT_LANG: "en", LANG: "en_US.UTF-8" } as NodeJS.ProcessEnv),
    ).toBe("zh");
    expect(
      resolveLocale("en", { AGYCRAFT_LANG: "zh", LANG: "zh_CN.UTF-8" } as NodeJS.ProcessEnv),
    ).toBe("en");
    expect(
      resolveLocale("auto", { AGYCRAFT_LANG: "zh", LANG: "en_US.UTF-8" } as NodeJS.ProcessEnv),
    ).toBe("zh");
    expect(
      resolveLocale("auto", { LANG: "zh_CN.UTF-8" } as NodeJS.ProcessEnv),
    ).toBe("zh");
    expect(
      resolveLocale(undefined, { LC_ALL: "zh_TW.UTF-8", LANG: "en_US.UTF-8" } as NodeJS.ProcessEnv),
    ).toBe("zh");
    expect(
      resolveLocale("auto", { LANG: "en_US.UTF-8" } as NodeJS.ProcessEnv),
    ).toBe("en");
    expect(resolveLocale(undefined, {} as NodeJS.ProcessEnv)).toBe("en");
  });

  it("strips *_zh in 'en' mode and promotes *_zh in 'zh' mode", () => {
    const sampleModel = {
      id: "gemini-4-neon",
      summary: "English summary",
      summary_zh: "中文摘要",
      best_for: ["Complex architecture"],
      best_for_zh: ["复杂架构设计"],
      pricing: {
        notes: "Paid tier",
        notes_zh: "付费档",
      },
    };

    const enModel = localizeModelEntry(sampleModel, "en") as Record<string, unknown>;
    expect(enModel.summary).toBe("English summary");
    expect("summary_zh" in enModel).toBe(false);
    expect("best_for_zh" in enModel).toBe(false);
    expect(CJK_RE.test(JSON.stringify(enModel))).toBe(false);

    const zhModel = localizeModelEntry(sampleModel, "zh") as Record<string, unknown>;
    expect(zhModel.summary).toBe("中文摘要");
    expect(zhModel.best_for).toEqual(["复杂架构设计"]);
    expect((zhModel.pricing as Record<string, unknown>).notes).toBe("付费档");
    expect("summary_zh" in zhModel).toBe(false);
  });

  it("localizes diagnosis entries and root reset_rules_notes_zh", () => {
    const diag = {
      id: "err-429",
      title: "429 Rate Limit",
      title_zh: "429 限流",
      root_cause: "Quota exhausted",
      root_cause_zh: "配额耗尽",
      fix_steps_zh: ["检查配额"],
      steps: ["Check quota"],
    };
    const zhDiag = localizeDiagnosisEntry(diag, "zh");
    expect(zhDiag.title).toBe("429 限流");
    expect(zhDiag.root_cause).toBe("配额耗尽");
    expect(zhDiag.steps).toEqual(["检查配额"]);

    const quotas = localizeSnapshotText(
      {
        reset_rules: { notes: "English reset note" },
        reset_rules_notes_zh: "中文重置说明",
      },
      "zh",
    );
    expect(quotas.reset_rules.notes).toBe("中文重置说明");
  });
});

describe("MCP Server adaptive i18n across all 5 tools", () => {
  let tempDir: string;
  let client: Client;
  let origLang: string | undefined;
  let origLcAll: string | undefined;
  let origAgycraftLang: string | undefined;

  beforeEach(async () => {
    origLang = process.env.LANG;
    origLcAll = process.env.LC_ALL;
    origAgycraftLang = process.env.AGYCRAFT_LANG;
    delete process.env.LC_ALL;
    delete process.env.AGYCRAFT_LANG;

    tempDir = await mkdtemp(join(tmpdir(), "agycraft-i18n-"));
    resetSaltCache();

    const usageLogPath = join(tempDir, "usage.jsonl");
    const saltPath = join(tempDir, ".salt");
    const now = new Date();
    for (let i = 0; i < 4; i += 1) {
      await appendUsageRecord(
        {
          ts: new Date(now.getTime() - i * 60_000).toISOString(),
          product: "agy",
          model: "gemini-4-neon",
          input_tokens: 20_000,
          output_tokens: 6_000,
          context_used_pct: 55,
          tool_calls: 2,
          turn_index: i + 1,
          auth_mode: "google_oauth",
        },
        { logPath: usageLogPath, saltPath },
      );
    }

    const server = createAgycraftServer({
      snapshotClient: new SnapshotClient({
        cacheDir: join(tempDir, "cache"),
        offlineOnly: true,
      }),
      usageLogPath,
      geminiOtelPath: join(tempDir, "nonexistent-otel.jsonl"),
      cliLogDir: null,
      authContext: {
        active_auth_mode: "google_oauth",
        has_mixed_auth: false,
        detected_modes: ["google_oauth"],
        env_conflicts: [],
        confidence: "high",
        evidence: ["test"],
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "i18n-test-client", version: "0.1.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
    if (origLang === undefined) delete process.env.LANG;
    else process.env.LANG = origLang;
    if (origLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = origLcAll;
    if (origAgycraftLang === undefined) delete process.env.AGYCRAFT_LANG;
    else process.env.AGYCRAFT_LANG = origAgycraftLang;
  });

  it("auto-switches between en and zh based on LANG=zh_CN.UTF-8 vs LANG=en_US.UTF-8", async () => {
    process.env.LANG = "en_US.UTF-8";
    const enRes = await client.callTool({
      name: "lookup_model_guide",
      arguments: { model_id: "gemini-4-neon", include_history: true, lang: "auto" },
    });
    const enPayload = JSON.parse((enRes.content[0] as { text: string }).text);
    expect(enPayload.locale).toBe("en");
    expect(CJK_RE.test(JSON.stringify(enPayload))).toBe(false);

    process.env.LANG = "zh_CN.UTF-8";
    const zhRes = await client.callTool({
      name: "lookup_model_guide",
      arguments: { model_id: "gemini-4-neon", include_history: true, lang: "auto" },
    });
    const zhPayload = JSON.parse((zhRes.content[0] as { text: string }).text);
    expect(zhPayload.locale).toBe("zh");
    expect(CJK_RE.test(zhPayload.models[0].summary)).toBe(true);
    expect(zhPayload.models[0].summary_zh).toBeUndefined();
  });

  it("supports explicit lang='en' and lang='zh' across diagnose_error, get_ecosystem_status, get_saving_recommendations, and analyze_token_usage", async () => {
    // 1. diagnose_error
    const diagEn = JSON.parse(
      (
        (
          await client.callTool({
            name: "diagnose_error",
            arguments: { error_text: "429 RESOURCE_EXHAUSTED limit: 0", lang: "en" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(diagEn.locale).toBe("en");
    expect(CJK_RE.test(JSON.stringify(diagEn))).toBe(false);

    const diagZh = JSON.parse(
      (
        (
          await client.callTool({
            name: "diagnose_error",
            arguments: { error_text: "429 RESOURCE_EXHAUSTED limit: 0", lang: "zh" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(diagZh.locale).toBe("zh");
    expect(CJK_RE.test(diagZh.root_cause)).toBe(true);

    // 2. get_ecosystem_status
    const statusEn = JSON.parse(
      (
        (
          await client.callTool({
            name: "get_ecosystem_status",
            arguments: { lang: "en" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(statusEn.locale).toBe("en");
    expect(CJK_RE.test(JSON.stringify(statusEn))).toBe(false);

    const statusZh = JSON.parse(
      (
        (
          await client.callTool({
            name: "get_ecosystem_status",
            arguments: { lang: "zh" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(statusZh.locale).toBe("zh");
    expect(CJK_RE.test(statusZh.quota_rules.notes)).toBe(true);
    expect(CJK_RE.test(statusZh.plans[0].name)).toBe(true);

    // 3. get_saving_recommendations
    const recEn = JSON.parse(
      (
        (
          await client.callTool({
            name: "get_saving_recommendations",
            arguments: { lang: "en" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(recEn.locale).toBe("en");
    expect(CJK_RE.test(JSON.stringify(recEn))).toBe(false);

    const recZh = JSON.parse(
      (
        (
          await client.callTool({
            name: "get_saving_recommendations",
            arguments: { lang: "zh" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(recZh.locale).toBe("zh");
    expect(
      recZh.recommendations.some((r: { action: string }) => CJK_RE.test(r.action)),
    ).toBe(true);

    // 4. analyze_token_usage
    const usageZh = JSON.parse(
      (
        (
          await client.callTool({
            name: "analyze_token_usage",
            arguments: { lang: "zh" },
          })
        ).content[0] as { text: string }
      ).text,
    );
    expect(usageZh.locale).toBe("zh");
    expect(CJK_RE.test(usageZh.privacy_note)).toBe(true);
  });
});
