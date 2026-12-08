import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeAntipatterns } from "../src/analyzers/antipatterns.js";
import { diagnoseError } from "../src/analyzers/error-diagnoser.js";
import { runDoctor } from "../src/cli/doctor.js";
import { detectAuthContext } from "../src/collectors/auth-detector.js";
import { loadBundledChannelRegistry } from "../src/collectors/channel-registry.js";
import { collectCliLogSignals } from "../src/collectors/cli-log.js";
import { SnapshotClient } from "../src/remote/snapshot-client.js";
import type { ChannelsSnapshot, DiagnosisEntry } from "../src/types.js";
import type { UsageRecord } from "../src/collectors/agy-hook.js";

describe("V2 Extensible Auth Channels & Isolated Diagnostics", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-channels-v2-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("loads bundled channels.json with 4 core channels and gcp_adc alias compatibility", () => {
    const registry = loadBundledChannelRegistry();
    expect(registry.hasChannel("google_oauth")).toBe(true);
    expect(registry.hasChannel("gcp_vertex_adc")).toBe(true);
    expect(registry.hasChannel("gcp_adc")).toBe(true);
    expect(registry.hasChannel("gemini_api_key")).toBe(true);
    expect(registry.hasChannel("api_key")).toBe(true);
    expect(registry.hasChannel("vertex_express_key")).toBe(true);
    expect(registry.resolveChannelId("gcp_adc")).toBe("gcp_vertex_adc");
    expect(registry.matchesChannel("gcp_adc", "gcp_vertex_adc")).toBe(true);
  });

  it("isolates diagnoseError prescriptions across google_oauth, gcp_vertex_adc, gemini_api_key, and vertex_express_key", () => {
    const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
    const ts = new Date(nowMs - 30 * 60_000).toISOString();

    // Mixed local records: 600k tokens on gcp_vertex_adc, only 5k tokens on google_oauth
    const mixedRecords: UsageRecord[] = [
      {
        ts,
        provider: "antigravity",
        product: "agy",
        session_hash: "s-oauth",
        model: "gemini-3.8-flash",
        input_tokens: 4000,
        output_tokens: 1000,
        tool_calls: 1,
        turn_index: 1,
        project_hash: null,
        auth_mode: "google_oauth",
        data_quality: "hook_with_tokens",
      },
      {
        ts,
        provider: "google",
        product: "gemini-cli",
        session_hash: "s-vertex",
        model: "gemini-4-neon",
        input_tokens: 550_000,
        output_tokens: 50_000,
        tool_calls: 2,
        turn_index: 1,
        project_hash: null,
        auth_mode: "gcp_adc",
        data_quality: "otel",
      },
    ];

    // 1. google_oauth: must NOT leak gcloud / aiplatform / Cloud Billing / aistudio / KV Cache 10%
    const oauthRes = diagnoseError({
      errorText: "429 RESOURCE_EXHAUSTED",
      authMode: "google_oauth",
      localRecords: mixedRecords,
      nowMs,
    });
    const oauthSerialized = JSON.stringify(oauthRes);
    expect(oauthRes.auth_channel_analysis?.resolved_channel).toBe("google_oauth");
    expect(oauthRes.attribution).toContain("FALSE EXHAUSTION");
    expect(oauthSerialized).not.toMatch(/gcloud|aiplatform|Cloud Billing|aistudio\.google\.com|10%/i);

    // 2. gcp_vertex_adc (and legacy alias gcp_adc): must NOT leak Reset Onboarding / 5h-7d / PT midnight
    for (const mode of ["gcp_vertex_adc", "gcp_adc"] as const) {
      const vertexRes = diagnoseError({
        errorText: "429 RESOURCE_EXHAUSTED",
        authMode: mode,
        localRecords: mixedRecords,
        nowMs,
      });
      const vertexSerialized = JSON.stringify(vertexRes);
      expect(vertexRes.auth_channel_analysis?.resolved_channel).toBe("gcp_vertex_adc");
      expect(vertexSerialized).toContain("GOOGLE_CLOUD_LOCATION=global");
      expect(vertexSerialized).not.toMatch(/Reset Onboarding|5-hour|7-day|PT midnight|oauth_creds\.json/i);
    }

    // 3. gemini_api_key vs vertex_express_key distinction
    const apiKeyRes = diagnoseError({
      errorText: "403 API_KEY_INVALID at https://generativelanguage.googleapis.com/v1beta/models",
    });
    expect(apiKeyRes.auth_channel_analysis?.resolved_channel).toBe("gemini_api_key");
    expect(JSON.stringify(apiKeyRes)).not.toContain("GOOGLE_CLOUD_LOCATION");

    const expressRes = diagnoseError({
      errorText:
        "429 RESOURCE_EXHAUSTED: Vertex AI Express Mode 90-day trial quota exceeded for GOOGLE_CLOUD_API_KEY",
    });
    expect(expressRes.auth_channel_analysis?.resolved_channel).toBe("vertex_express_key");
    expect(JSON.stringify(expressRes)).toContain("Express");

    // 4. Cross-talk detection: expected google_oauth, error signature hits gemini_api_key
    const crossTalkRes = diagnoseError({
      errorText: "429 RESOURCE_EXHAUSTED from https://generativelanguage.googleapis.com",
      authMode: "google_oauth",
    });
    expect(crossTalkRes.auth_channel_analysis?.cross_talk_detected).toBe(true);
    expect(crossTalkRes.auth_channel_analysis?.expected_channel).toBe("google_oauth");
    expect(crossTalkRes.auth_channel_analysis?.resolved_channel).toBe("gemini_api_key");
    expect(crossTalkRes.auth_channel_analysis?.isolation_commands?.length).toBeGreaterThan(0);
  });

  it("applies DiagnosisEntry channel_variants over generic prescription", () => {
    const entries: DiagnosisEntry[] = [
      {
        id: "google-429-desync",
        slug: "429-desync",
        provider: "google",
        domain: "quota",
        title: "Generic 429",
        severity: "critical",
        products: ["agy", "gemini-cli"],
        error_codes: ["429", "RESOURCE_EXHAUSTED"],
        error_patterns: ["RESOURCE_EXHAUSTED"],
        root_cause: "Generic root cause",
        steps: ["Generic step"],
        commands: [{ label: "Generic", os: "all", command: "echo generic" }],
        verify_command: "echo verify",
        dont_dos: ["Do not loop"],
        deep_link: "https://modelcraft.dev/fix/quota/429-desync",
        channel_variants: {
          gcp_vertex_adc: {
            root_cause: "Vertex AI project RPM/TPM or DSQ saturation.",
            commands: [
              { label: "Switch to global", os: "unix", command: "export GOOGLE_CLOUD_LOCATION=global" },
            ],
          },
        },
      },
    ];

    const res = diagnoseError({
      errorText: "429 RESOURCE_EXHAUSTED",
      authMode: "gcp_vertex_adc",
      diagnosisEntries: entries,
    });
    expect(res.root_cause).toBe("Vertex AI project RPM/TPM or DSQ saturation.");
    expect(res.commands[0]?.command).toBe("export GOOGLE_CLOUD_LOCATION=global");
  });

  it("produces channel_reports and policy-driven recommendations in analyzeAntipatterns", () => {
    const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
    const h1 = new Date(nowMs - 3 * 3600_000).toISOString();
    const h2 = new Date(nowMs - 2 * 3600_000).toISOString();
    const h3 = new Date(nowMs - 1 * 3600_000).toISOString();
    const h4 = new Date(nowMs - 30 * 60_000).toISOString();

    const records: UsageRecord[] = [
      // google_oauth records (burst 429 + background cli-log should NOT trigger background_spend_warning)
      ...Array.from({ length: 4 }, (_, i) => ({
        ts: [h1, h2, h3, h4][i]!,
        provider: "antigravity" as const,
        product: "agy" as const,
        session_hash: "oauth-s1",
        model: "gemini-3.5-flash-lite",
        input_tokens: i === 0 ? 100_000 : 1000,
        output_tokens: 200,
        tool_calls: 0,
        turn_index: i + 1,
        project_hash: null,
        auth_mode: "google_oauth",
        error_code: i === 0 ? "429" : null,
        data_quality: "estimated_from_cli_log" as const,
      })),
      // gcp_vertex_adc records (burst 429 + background cli-log SHOULD trigger burst_rpm_tpm_throttling & background_spend_warning)
      ...Array.from({ length: 4 }, (_, i) => ({
        ts: [h1, h2, h3, h4][i]!,
        provider: "google" as const,
        product: "gemini-cli" as const,
        session_hash: "vertex-s1",
        model: "gemini-3.5-flash-lite",
        input_tokens: i === 0 ? 100_000 : 3000,
        output_tokens: 200,
        tool_calls: 0,
        turn_index: i + 1,
        project_hash: null,
        auth_mode: "gcp_adc",
        error_code: i === 0 ? "429" : null,
        data_quality: "estimated_from_cli_log" as const,
      })),
    ];

    const report = analyzeAntipatterns(records, {
      window: "24h",
      authMode: "auto",
      nowMs,
    });

    expect(report.channel_reports).toBeDefined();
    const oauthReport = report.channel_reports!["google_oauth"]!;
    const vertexReport = report.channel_reports!["gcp_vertex_adc"]!;
    expect(oauthReport).toBeDefined();
    expect(vertexReport).toBeDefined();

    expect(oauthReport.recommendations.some((r) => r.category === "peak_window_misalignment")).toBe(true);
    expect(oauthReport.recommendations.some((r) => r.category === "background_spend_warning")).toBe(false);

    expect(vertexReport.recommendations.some((r) => r.category === "burst_rpm_tpm_throttling")).toBe(true);
    const bgRec = vertexReport.recommendations.find((r) => r.category === "background_spend_warning");
    expect(bgRec).toBeDefined();
    expect(bgRec!.title).toContain("Sonar");
    expect(bgRec!.title).toContain("CHECKPOINT");
    expect(bgRec!.evidence).toContain("externalMonitorConfigManager");
    expect(bgRec!.evidence).toContain("MODEL_TIER_FLASH_LITE");
    expect(bgRec!.evidence).toContain("gcp_vertex_adc");
    expect(bgRec!.action).toMatch(/Sonar|MODEL_TIER_FLASH_LITE|Vertex AI/i);
    expect(bgRec!.action).toContain("CHECKPOINT");

    const zhReport = analyzeAntipatterns(records, {
      window: "24h",
      authMode: "gcp_adc",
      locale: "zh",
      nowMs,
    });
    const zhBgRec = zhReport.recommendations.find((r) => r.category === "background_spend_warning");
    expect(zhBgRec).toBeDefined();
    expect(zhBgRec!.title).toContain("Sonar");
    expect(zhBgRec!.evidence).toContain("并非外部恶意进程或独立死循环脚本");
    expect(zhBgRec!.action).toMatch(/externalMonitorConfigManager|MODEL_TIER_FLASH_LITE|Vertex AI/i);
  });

  it("emits auth_mixed_isolation check in runDoctor when multiple channels coexist", async () => {
    await mkdir(join(tempDir, ".gemini"), { recursive: true });
    await writeFile(join(tempDir, ".gemini", "oauth_creds.json"), "{}", "utf8");

    const mixedReport = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      env: { GEMINI_API_KEY: "secret-key-never-logged" },
      skipBinaryChecks: true,
    });
    const mixedCheck = mixedReport.checks.find((c) => c.id === "auth_mixed_isolation");
    expect(mixedCheck?.severity).toBe("warn");
    expect(mixedCheck?.title).toContain("google_oauth");
    expect(mixedCheck?.title).toContain("gemini_api_key");
    expect(JSON.stringify(mixedReport)).not.toContain("secret-key-never-logged");

    const singleReport = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      env: {},
      skipBinaryChecks: true,
    });
    const singleCheck = singleReport.checks.find((c) => c.id === "auth_mixed_isolation");
    expect(singleCheck?.severity).toBe("ok");
    expect(singleCheck?.title).toContain("google_oauth");
  });

  it("supports zero-code new channel injection (mock_enterprise_oidc) across detector, cli-log, diagnoser, antipatterns, and doctor", async () => {
    const base = loadBundledChannelRegistry().getChannels().map((c) => c.definition);
    const customSnapshot: ChannelsSnapshot = {
      schema_version: "1.0.0",
      generated_at: "2026-12-02T00:00:00Z",
      channels: [
        ...base,
        {
          channel_id: "mock_enterprise_oidc",
          display_name: "Mock Enterprise OIDC Gateway",
          category: "enterprise_gateway",
          billing_model: "enterprise_seat",
          priority: 95,
          detection: {
            endpoint_regexes: ["gw\\.corp-ai\\.internal"],
            log_auth_method_values: ["corp_oidc"],
            env_presence_keys: ["MOCK_ENTERPRISE_OIDC_TOKEN"],
            env_conflict_keys: ["GEMINI_API_KEY"],
            local_config_files: ["~/.corp_oidc_session"],
          },
          error_signature_regexes: ["gw\\.corp-ai\\.internal", "CORP_OIDC_EXPIRED"],
          quota_reset_policy: {
            window_type: "enterprise_seat_daily",
            reset_timezone: "UTC",
            reset_clock: "00:00",
            supports_kv_cache_discount: true,
            kv_cache_discount_rate: "15%",
            background_call_billed: true,
            thinking_bucket_multiplier: null,
          },
          recommended_behaviors: {
            thinking_guidance: "Enterprise OIDC seat: use Medium Thinking for routine PRs.",
            kv_cache_guidance: "Keep corporate prompt prefixes stable for 15% gateway cache discount.",
            throttling_guidance: "Contact corporate AI gateway admin or refresh SSO token via corp-sso login.",
            background_spend_guidance: "Corporate gateway bills background monitor calls against team seat quota.",
            isolation_commands: ["unset GEMINI_API_KEY GOOGLE_API_KEY"],
            verify_command: "corp-sso status --check",
          },
        },
      ],
    };

    // 1. Auth detector (zero-plaintext env & local config file)
    await writeFile(join(tempDir, ".corp_oidc_session"), "secret-oidc-session", "utf8");
    const authCtx = await detectAuthContext({
      homeDir: tempDir,
      env: { MOCK_ENTERPRISE_OIDC_TOKEN: "secret-oidc-jwt-never-exposed" },
      channelsSnapshot: customSnapshot,
    });
    expect(authCtx.active_auth_mode).toBe("mock_enterprise_oidc");
    expect(authCtx.detected_modes).toContain("mock_enterprise_oidc");
    expect(JSON.stringify(authCtx)).not.toContain("secret-oidc-jwt-never-exposed");
    expect(JSON.stringify(authCtx)).not.toContain("secret-oidc-session");

    // 2. CLI log endpoint & method parsing
    const logDir = join(tempDir, "logs");
    await mkdir(logDir, { recursive: true });
    const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
    await writeFile(
      join(logDir, "cli-20261202.log"),
      [
        "2026-12-02T11:50:00.000Z INFO applyAuthResult: authMethod=corp_oidc",
        "2026-12-02T11:55:00.000Z INFO http: POST https://gw.corp-ai.internal/v1/models/gemini-4-hydrogen:generateContent",
      ].join("\n") + "\n",
      "utf8",
    );
    const cliSignals = await collectCliLogSignals({
      cliLogDir: logDir,
      saltPath: join(tempDir, ".salt"),
      nowMs,
      channelsSnapshot: customSnapshot,
    });
    expect(cliSignals.authEvents.some((e) => e.authMode === "mock_enterprise_oidc")).toBe(true);

    // 3. Error diagnoser
    const diag = diagnoseError({
      errorText: "429 CORP_OIDC_EXPIRED at https://gw.corp-ai.internal",
      channels: customSnapshot,
    });
    expect(diag.auth_channel_analysis?.resolved_channel).toBe("mock_enterprise_oidc");
    expect(diag.verify_command).toBe("corp-sso status --check");
    expect(diag.root_cause).toContain("corp-sso login");

    // 4. Antipatterns
    const h1 = new Date(nowMs - 3 * 3600_000).toISOString();
    const h2 = new Date(nowMs - 2 * 3600_000).toISOString();
    const h3 = new Date(nowMs - 1 * 3600_000).toISOString();
    const anti = analyzeAntipatterns(
      [h1, h2, h3].map((ts, idx) => ({
        ts,
        provider: "google",
        product: "cli",
        session_hash: "oidc-s1",
        model: "gemini-4-neon",
        input_tokens: idx === 0 ? 50_000 : 1000,
        output_tokens: 20_000,
        tool_calls: 1,
        turn_index: idx + 1,
        project_hash: null,
        auth_mode: "mock_enterprise_oidc",
        error_code: idx === 0 ? "429" : null,
        data_quality: "estimated_from_cli_log",
      })),
      {
        window: "24h",
        authMode: "mock_enterprise_oidc",
        channels: customSnapshot,
        nowMs,
      },
    );
    expect(anti.recommendations.some((r) => r.category === "thinking_downgrade")).toBe(true);
    expect(anti.recommendations.some((r) => r.category === "background_spend_warning")).toBe(true);
    expect(JSON.stringify(anti)).toContain("corp-sso");

    // 5. Doctor
    const doc = await runDoctor({
      cwd: tempDir,
      homeDir: tempDir,
      env: { MOCK_ENTERPRISE_OIDC_TOKEN: "secret-oidc-jwt" },
      channels: customSnapshot,
      skipBinaryChecks: true,
    });
    const docCheck = doc.checks.find((c) => c.id === "auth_mixed_isolation");
    expect(docCheck?.severity).toBe("ok");
    expect(docCheck?.title).toContain("mock_enterprise_oidc");
    expect(docCheck?.fix_hint).toBe("corp-sso status --check");
  });

  it("SnapshotClient fetches channels.json and falls back to bundled snapshot when offline", async () => {
    const client = new SnapshotClient({
      cacheDir: join(tempDir, "cache"),
      offlineOnly: true,
    });
    const snap = await client.get("channels");
    expect(snap.source).toBe("bundled_fallback");
    expect((snap.data.channels ?? snap.data.auth_channels ?? []).length).toBeGreaterThanOrEqual(4);
  });
});
