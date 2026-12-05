import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_DATA_URLS,
  SnapshotClient,
} from "../src/remote/snapshot-client.js";
import type { SnapshotName } from "../src/types.js";

describe("SnapshotClient", () => {
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "agycraft-cache-"));
  });

  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  it("loads all 6 bundled offline fallback snapshots cleanly", async () => {
    const client = new SnapshotClient({ cacheDir, offlineOnly: true });
    const names: SnapshotName[] = [
      "models",
      "chronicle",
      "diagnosis",
      "quotas",
      "status",
      "updates",
    ];

    for (const name of names) {
      const res = await client.get(name);
      expect(res.source).toBe("bundled_fallback");
      expect(res.data.schema_version).toBe("1.0.0");
    }
  });

  it("performs strictly one-way GET with zero user headers and respects ETag cache", async () => {
    const requests: Array<{ url: string; method?: string; headers?: HeadersInit }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({ url, method: init?.method, headers: init?.headers });
      return new Response(
        JSON.stringify({
          schema_version: "1.0.0",
          generated_at: "2026-11-26T00:00:00Z",
          overall_status: "operational",
          surfaces: [],
          active_incidents: [],
          latest_versions: {},
          sources_checked: [],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            etag: '"v1-abc"',
          },
        },
      );
    };

    const client = new SnapshotClient({
      baseUrl: "https://modelcraft.dev/data/v1",
      cacheDir,
      fetchFn: mockFetch,
    });

    const first = await client.get("status");
    expect(first.source).toBe("remote");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe("https://modelcraft.dev/data/v1/status.json");
    // No query params, no Authorization header
    expect(requests[0]?.url).not.toContain("?");
    expect(JSON.stringify(requests[0]?.headers)).not.toContain("Authorization");

    // Second call within TTL hits local cache without another network call
    const second = await client.get("status");
    expect(second.source).toBe("cache");
    expect(requests).toHaveLength(1);
  });

  it("falls back to bundled snapshots when network fails", async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error("ENOTFOUND offline");
    };
    const client = new SnapshotClient({
      cacheDir,
      fetchFn: failingFetch,
    });

    const res = await client.get("diagnosis");
    expect(res.source).toBe("bundled_fallback");
    expect(res.data.entries.length).toBeGreaterThanOrEqual(5);
  });

  it("bypasses stale pkg_version cache without sending old ETag and prefers bundled fallback when offline", async () => {
    // 1. Prime cache under older pkgVersion "0.2.0"
    const oldBundled = await readFile(
      join(process.cwd(), "snapshots", "status.json"),
      "utf8",
    );
    const oldPayload = {
      ...(JSON.parse(oldBundled) as Record<string, unknown>),
      generated_at: "2026-01-01T00:00:00.000Z",
    };
    await writeFile(join(cacheDir, "status.json"), JSON.stringify(oldPayload), "utf8");
    await writeFile(
      join(cacheDir, "status.meta.json"),
      JSON.stringify({
        etag: '"old-etag-020"',
        fetched_at_ms: Date.now(),
        pkg_version: "0.2.0",
      }),
      "utf8",
    );

    // 2. Upgraded client ("0.2.1") in offline mode must ignore old-version cache & use bundled fallback
    const offlineClient = new SnapshotClient({
      cacheDir,
      offlineOnly: true,
      pkgVersion: "0.2.1",
    });
    const offlineRes = await offlineClient.get("status");
    expect(offlineRes.source).toBe("bundled_fallback");
    expect(offlineRes.data.generated_at).not.toBe("2026-01-01T00:00:00.000Z");

    // 3. Online upgraded client must bypass TTL and NOT send old ETag or any telemetry headers/params
    const seenRequests: Array<{ url: string; headers: Headers }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      seenRequests.push({
        url: String(input),
        headers: new Headers(init?.headers),
      });
      return new Response(
        JSON.stringify({
          ...(JSON.parse(oldBundled) as Record<string, unknown>),
          generated_at: "2026-12-02T00:00:00.000Z",
        }),
        { status: 200, headers: { etag: '"new-etag-021"' } },
      );
    };

    const onlineClient = new SnapshotClient({
      cacheDir,
      fetchFn: mockFetch,
      pkgVersion: "0.2.1",
    });
    const onlineRes = await onlineClient.get("status");
    expect(onlineRes.source).toBe("remote");
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.url).not.toContain("pkg_version");
    expect(seenRequests[0]!.headers.get("if-none-match")).toBeNull();
    expect([...seenRequests[0]!.headers.keys()]).toEqual(["accept"]);
  });

  it("performs anti-regression merge on remote models.json when anthropic or historical entries are missing", async () => {
    const partialRemoteModels = {
      schema_version: "1.0.0",
      generated_at: "2026-12-02T04:00:00.000Z",
      providers: [{ id: "google", name: "Google Gemini" }],
      models: [
        {
          id: "gemini-4-hydrogen",
          provider: "google",
          api_model_id: "gemini-4-hydrogen",
          display_name: "Gemini 4 Hydrogen (Remote Updated)",
          family: "Gemini 4",
          lifecycle: "active",
          summary: "Remote updated summary",
          specs: {
            context_window_tokens: 1048576,
            max_output_tokens: 65536,
            supports_thinking: true,
            thinking_levels: ["low", "medium", "high"],
            implicit_cache_min_tokens: 4096,
            speed_tier: "fast",
            reasoning_tier: "high",
            modalities_in: ["text"],
            modalities_out: ["text"],
          },
          pricing: {
            input_per_1m_usd: 0.4,
            output_per_1m_usd: 2.8,
            thinking_billed_as_output: true,
          },
          quota_profile: { shared_bucket_cost_tier: "low" },
          best_for: [],
          not_recommended_for: [],
          official_source_urls: [],
        },
      ],
      orchestrator_recipes: [],
    };

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify(partialRemoteModels), {
        status: 200,
        headers: { etag: '"models-partial"' },
      });

    const client = new SnapshotClient({
      cacheDir,
      fetchFn: mockFetch,
      pkgVersion: "0.2.1",
    });

    const res = await client.get("models");
    expect(res.source).toBe("remote");
    // Remote entry takes precedence
    const hydrogen = res.data.models.find((m) => m.id === "gemini-4-hydrogen");
    expect(hydrogen?.pricing.input_per_1m_usd).toBe(0.4);
    // Bundled anthropic & historical models are backfilled
    expect(res.data.models.some((m) => m.provider === "anthropic")).toBe(true);
    expect(res.data.providers.some((p) => (typeof p === "string" ? p : p.id) === "anthropic")).toBe(true);
    expect(res.data.normalization_rules?.enum_mappings).toBeDefined();
  });

  it("falls back across DEFAULT_DATA_URLS in order and records hit source_url", async () => {
    const attempted: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      attempted.push(url);
      if (url.startsWith(DEFAULT_DATA_URLS[0])) {
        throw new Error("jsDelivr timeout");
      }
      if (url.startsWith(DEFAULT_DATA_URLS[1])) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          schema_version: "1.0.0",
          generated_at: "2026-12-05T00:00:00Z",
          overall_status: "operational",
          surfaces: [],
          active_incidents: [],
          latest_versions: { agycraft_mcp: "0.2.6" },
          sources_checked: [],
        }),
        { status: 200, headers: { etag: '"raw-etag"' } },
      );
    };

    const client = new SnapshotClient({ cacheDir, fetchFn: mockFetch });
    const res = await client.get("status");

    expect(attempted).toEqual([
      `${DEFAULT_DATA_URLS[0]}/status.json`,
      `${DEFAULT_DATA_URLS[1]}/status.json`,
      `${DEFAULT_DATA_URLS[2]}/status.json`,
    ]);
    expect(res.source).toBe("remote");
    expect(res.source_url).toBe(`${DEFAULT_DATA_URLS[2]}/status.json`);
    expect(res.data.latest_versions.agycraft_mcp).toBe("0.2.6");

    // Subsequent TTL cache hit preserves source_url without hitting network
    const cachedRes = await client.get("status");
    expect(cachedRes.source).toBe("cache");
    expect(cachedRes.source_url).toBe(`${DEFAULT_DATA_URLS[2]}/status.json`);
    expect(attempted).toHaveLength(3);
  });
});
