import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCacheDir, getPackageVersion, getSnapshotsDir } from "../paths.js";
import type {
  ModelsSnapshot,
  NormalizationRules,
  SnapshotMap,
  SnapshotName,
} from "../types.js";

export const DEFAULT_DATA_URLS = [
  "https://cdn.jsdelivr.net/gh/YuchengWang/modelcraft-data@main/data/v1",
  "https://yuchengwang.github.io/modelcraft-data/data/v1",
  "https://raw.githubusercontent.com/YuchengWang/modelcraft-data/main/data/v1",
] as const;

const TTL_MS: Record<SnapshotName, number> = {
  status: 5 * 60 * 1000,
  updates: 15 * 60 * 1000,
  models: 6 * 60 * 60 * 1000,
  chronicle: 6 * 60 * 60 * 1000,
  diagnosis: 6 * 60 * 60 * 1000,
  quotas: 6 * 60 * 60 * 1000,
  channels: 6 * 60 * 60 * 1000,
};

interface CacheMeta {
  etag: string | null;
  fetched_at_ms: number;
  pkg_version?: string;
  source_url?: string;
}

export interface SnapshotFetchResult<T> {
  data: T;
  source: "remote" | "cache" | "bundled_fallback";
  source_url?: string;
}

export interface SnapshotClientOptions {
  baseUrl?: string;
  cacheDir?: string;
  snapshotsDir?: string;
  fetchFn?: typeof fetch;
  offlineOnly?: boolean;
  timeoutMs?: number;
  pkgVersion?: string;
}

function getProviderId(p: string | { id: string }): string {
  return typeof p === "string" ? p : p.id;
}

function mergeNormalizationRules(
  remote?: NormalizationRules,
  fallback?: NormalizationRules,
): NormalizationRules | undefined {
  if (!remote) return fallback;
  if (!fallback) return remote;
  return {
    rules_version: remote.rules_version ?? fallback.rules_version,
    placeholder_prefixes: remote.placeholder_prefixes ?? fallback.placeholder_prefixes,
    enum_mappings: remote.enum_mappings ?? fallback.enum_mappings,
    prefix_strip_patterns: remote.prefix_strip_patterns ?? fallback.prefix_strip_patterns,
    suffix_strip_patterns: remote.suffix_strip_patterns ?? fallback.suffix_strip_patterns,
    version_format_rules: remote.version_format_rules ?? fallback.version_format_rules,
    fallback_pricing: remote.fallback_pricing ?? fallback.fallback_pricing,
  };
}

/**
 * Anti-regression merge for remote models.json:
 * Keeps all remote entries as authoritative, while backfilling any missing
 * providers or historical/anthropic models from bundledFallback.
 */
export function mergeModelsSnapshotWithFallback(
  remote: ModelsSnapshot,
  fallback: ModelsSnapshot,
): ModelsSnapshot {
  const remoteProviders = Array.isArray(remote.providers) ? remote.providers : [];
  const fallbackProviders = Array.isArray(fallback.providers) ? fallback.providers : [];
  const seenProviderIds = new Set(remoteProviders.map((p) => getProviderId(p).toLowerCase()));
  const mergedProviders = [
    ...remoteProviders,
    ...fallbackProviders.filter((p) => !seenProviderIds.has(getProviderId(p).toLowerCase())),
  ];

  const remoteModels = Array.isArray(remote.models) ? remote.models : [];
  const fallbackModels = Array.isArray(fallback.models) ? fallback.models : [];
  const seenIds = new Set(remoteModels.map((m) => m.id.toLowerCase()));
  const seenApiIds = new Set(remoteModels.map((m) => m.api_model_id.toLowerCase()));
  const mergedModels = [
    ...remoteModels,
    ...fallbackModels.filter(
      (m) =>
        !seenIds.has(m.id.toLowerCase()) &&
        !seenApiIds.has(m.api_model_id.toLowerCase()),
    ),
  ];

  const mergedRules = mergeNormalizationRules(
    remote.normalization_rules,
    fallback.normalization_rules,
  );

  const mergedRecipes =
    Array.isArray(remote.orchestrator_recipes) && remote.orchestrator_recipes.length > 0
      ? remote.orchestrator_recipes
      : (fallback.orchestrator_recipes ?? []);

  return {
    ...remote,
    providers: mergedProviders,
    models: mergedModels,
    ...(mergedRules ? { normalization_rules: mergedRules } : {}),
    orchestrator_recipes: mergedRecipes,
  };
}

function isCachedNewerThanBundled(cachedData: unknown, bundledData: unknown): boolean {
  const cachedTs =
    cachedData &&
    typeof cachedData === "object" &&
    "generated_at" in cachedData &&
    typeof (cachedData as { generated_at?: unknown }).generated_at === "string"
      ? Date.parse((cachedData as { generated_at: string }).generated_at)
      : Number.NaN;
  const bundledTs =
    bundledData &&
    typeof bundledData === "object" &&
    "generated_at" in bundledData &&
    typeof (bundledData as { generated_at?: unknown }).generated_at === "string"
      ? Date.parse((bundledData as { generated_at: string }).generated_at)
      : Number.NaN;

  if (Number.isNaN(cachedTs) || Number.isNaN(bundledTs)) {
    return false;
  }
  return cachedTs > bundledTs;
}

/**
 * One-way read-only snapshot client.
 * PRIVACY RED LINE:
 * - Only performs GET requests to public static JSON at AGYCRAFT_DATA_URL / MODELCRAFT_DATA_URL (or DEFAULT_DATA_URLS).
 * - NEVER sends user identifiers, telemetry, query params, cookies, or authorization headers.
 * - NEVER contacts Google/AGY internal endpoints.
 */
export class SnapshotClient {
  private readonly baseUrls: string[];
  private readonly cacheDir: string;
  private readonly snapshotsDir: string;
  private readonly fetchFn: typeof fetch;
  private readonly offlineOnly: boolean;
  private readonly timeoutMs: number;
  private readonly pkgVersion: string;

  constructor(options?: SnapshotClientOptions) {
    const envUrl =
      process.env.AGYCRAFT_DATA_URL?.trim() ||
      process.env.MODELCRAFT_DATA_URL?.trim();
    const explicitUrl = options?.baseUrl?.trim() || envUrl;
    this.baseUrls = explicitUrl
      ? [explicitUrl.replace(/\/+$/, "")]
      : [...DEFAULT_DATA_URLS];
    this.cacheDir = options?.cacheDir ?? getCacheDir();
    this.snapshotsDir = options?.snapshotsDir ?? getSnapshotsDir();
    this.fetchFn = options?.fetchFn ?? globalThis.fetch;
    this.offlineOnly =
      options?.offlineOnly ?? process.env.AGYCRAFT_OFFLINE === "1";
    this.timeoutMs = options?.timeoutMs ?? 4000;
    this.pkgVersion = options?.pkgVersion ?? getPackageVersion();
  }

  async get<K extends SnapshotName>(
    name: K,
  ): Promise<SnapshotFetchResult<SnapshotMap[K]>> {
    const cacheFile = join(this.cacheDir, `${name}.json`);
    const metaFile = join(this.cacheDir, `${name}.meta.json`);
    const ttl = TTL_MS[name];

    const cached = await this.readCache<SnapshotMap[K]>(cacheFile, metaFile);
    const versionMatches = cached?.meta.pkg_version === this.pkgVersion;
    const now = Date.now();

    if (cached && versionMatches && now - cached.meta.fetched_at_ms < ttl) {
      return {
        data: cached.data,
        source: "cache",
        ...(cached.meta.source_url ? { source_url: cached.meta.source_url } : {}),
      };
    }

    if (!this.offlineOnly) {
      const remoteResult = await this.fetchRemote<SnapshotMap[K]>(
        name,
        versionMatches ? (cached?.meta.etag ?? null) : null,
        cacheFile,
        metaFile,
        versionMatches ? (cached?.data ?? null) : null,
        versionMatches ? (cached?.meta.source_url ?? null) : null,
      );
      if (remoteResult) {
        return remoteResult;
      }
    }

    const fallback = await this.readBundledFallback<SnapshotMap[K]>(name);
    if (cached && versionMatches && isCachedNewerThanBundled(cached.data, fallback)) {
      return {
        data: cached.data,
        source: "cache",
        ...(cached.meta.source_url ? { source_url: cached.meta.source_url } : {}),
      };
    }

    return { data: fallback, source: "bundled_fallback" };
  }

  private async readCache<T>(
    cacheFile: string,
    metaFile: string,
  ): Promise<{ data: T; meta: CacheMeta } | null> {
    try {
      const [rawJson, rawMeta] = await Promise.all([
        readFile(cacheFile, "utf8"),
        readFile(metaFile, "utf8"),
      ]);
      const data = JSON.parse(rawJson) as T;
      const meta = JSON.parse(rawMeta) as CacheMeta;
      return { data, meta };
    } catch {
      return null;
    }
  }

  private async writeCache<T>(
    cacheFile: string,
    metaFile: string,
    data: T,
    etag: string | null,
    sourceUrl?: string,
  ): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true });
      const meta: CacheMeta = {
        etag,
        fetched_at_ms: Date.now(),
        pkg_version: this.pkgVersion,
        ...(sourceUrl ? { source_url: sourceUrl } : {}),
      };
      await Promise.all([
        writeFile(cacheFile, JSON.stringify(data), "utf8"),
        writeFile(metaFile, JSON.stringify(meta), "utf8"),
      ]);
    } catch {
      // Cache write failure is non-fatal
    }
  }

  private async fetchRemote<T>(
    name: SnapshotName,
    etag: string | null,
    cacheFile: string,
    metaFile: string,
    cachedData: T | null,
    cachedSourceUrl: string | null,
  ): Promise<SnapshotFetchResult<T> | null> {
    for (const baseUrl of this.baseUrls) {
      const url = `${baseUrl}/${name}.json`;
      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (etag && (!cachedSourceUrl || cachedSourceUrl === url)) {
        headers["If-None-Match"] = etag;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const resp = await this.fetchFn(url, {
          method: "GET",
          headers,
          signal: controller.signal,
        });

        if (resp.status === 304 && cachedData !== null) {
          await this.writeCache(cacheFile, metaFile, cachedData, etag, url);
          return { data: cachedData, source: "cache", source_url: url };
        }

        if (!resp.ok) {
          continue;
        }

        let data = (await resp.json()) as T;
        if (name === "models") {
          const modelsData = data as unknown as ModelsSnapshot;
          if (!modelsData || !Array.isArray(modelsData.models) || modelsData.models.length === 0) {
            continue;
          }
          try {
            const fallback = await this.readBundledFallback<ModelsSnapshot>("models");
            data = mergeModelsSnapshotWithFallback(modelsData, fallback) as unknown as T;
          } catch {
            // Proceed with remote models snapshot if bundled fallback is unavailable
          }
        }

        const newEtag = resp.headers.get("etag");
        await this.writeCache(cacheFile, metaFile, data, newEtag, url);
        return { data, source: "remote", source_url: url };
      } catch {
        continue;
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }

  private async readBundledFallback<T>(name: SnapshotName): Promise<T> {
    const filePath = join(this.snapshotsDir, `${name}.json`);
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  }
}
