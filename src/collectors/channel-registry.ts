import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getSnapshotsDir } from "../paths.js";
import type { SnapshotClient } from "../remote/snapshot-client.js";
import type { AuthChannelDefinition, AuthMode, ChannelsSnapshot } from "../types.js";

export interface CompiledAuthChannel {
  definition: AuthChannelDefinition;
  channelId: string;
  legacyId?: string;
  aliases: string[];
  endpointRegexes: RegExp[];
  logAuthMethodValues: Set<string>;
  settingsAuthTypePatterns: string[];
  envPresenceKeys: string[];
  envTrueOnlyKeys: Set<string>;
  envConflictKeys: string[];
  localConfigFiles: string[];
  agySettingsKeys: string[];
  errorSignatureRegexes: RegExp[];
}

function compileRegexList(patterns: string[] | undefined): RegExp[] {
  if (!Array.isArray(patterns)) {
    return [];
  }
  const compiled: RegExp[] = [];
  for (const p of patterns) {
    if (typeof p !== "string" || p.trim().length === 0) {
      continue;
    }
    try {
      compiled.push(new RegExp(p, "i"));
    } catch {
      // Skip invalid regex from remote snapshot safely
    }
  }
  return compiled;
}

function isNonEmptyEnv(val: string | undefined): boolean {
  return typeof val === "string" && val.trim().length > 0;
}

function isTruthyEnv(val: string | undefined): boolean {
  if (typeof val !== "string") {
    return false;
  }
  const lower = val.trim().toLowerCase();
  return lower === "1" || lower === "true" || lower === "yes";
}

export class ChannelRegistry {
  private readonly channels: CompiledAuthChannel[];
  private readonly byIdOrAlias = new Map<string, CompiledAuthChannel>();

  constructor(snapshot: ChannelsSnapshot) {
    const rawChannels = Array.isArray(snapshot.channels)
      ? snapshot.channels
      : Array.isArray(snapshot.auth_channels)
        ? snapshot.auth_channels
        : [];
    this.channels = rawChannels.map((def) => {
      const aliases = Array.isArray(def.aliases) ? def.aliases : [];
      const idLower = def.channel_id.toLowerCase();
      const logValues = new Set(
        (def.detection?.log_auth_method_values ?? []).map((v) => v.trim().toLowerCase()),
      );
      const settingsPatterns = (def.detection?.settings_auth_type_patterns ?? []).map((v) =>
        v.trim().toLowerCase(),
      );
      const agyKeys = [...(def.detection?.agy_settings_keys ?? [])];

      if (idLower === "google_oauth") {
        logValues.add("consumer");
        if (!settingsPatterns.includes("oauth")) {
          settingsPatterns.push("oauth");
        }
      } else if (idLower === "gcp_adc" || idLower === "gcp_vertex_adc") {
        logValues.add("gcp");
        if (!agyKeys.includes("gcp")) {
          agyKeys.push("gcp");
        }
      }

      const resolvedLegacyId =
        def.legacy_id ??
        (idLower === "gcp_vertex_adc"
          ? "gcp_adc"
          : idLower === "gemini_api_key"
            ? "api_key"
            : undefined);

      const compiled: CompiledAuthChannel = {
        definition: def,
        channelId: def.channel_id,
        legacyId: resolvedLegacyId,
        aliases,
        endpointRegexes: compileRegexList(def.detection?.endpoint_regexes),
        logAuthMethodValues: logValues,
        settingsAuthTypePatterns: settingsPatterns,
        envPresenceKeys: def.detection?.env_presence_keys ?? [],
        envTrueOnlyKeys: new Set(def.detection?.env_true_only_keys ?? []),
        envConflictKeys: def.detection?.env_conflict_keys ?? [],
        localConfigFiles: def.detection?.local_config_files ?? [],
        agySettingsKeys: agyKeys,
        errorSignatureRegexes: compileRegexList(def.error_signature_regexes),
      };

      this.byIdOrAlias.set(def.channel_id.toLowerCase(), compiled);
      if (def.legacy_id) {
        this.byIdOrAlias.set(def.legacy_id.toLowerCase(), compiled);
      }
      for (const alias of aliases) {
        this.byIdOrAlias.set(alias.toLowerCase(), compiled);
      }
      return compiled;
    });
  }

  static fromSnapshot(snapshot: ChannelsSnapshot): ChannelRegistry {
    return new ChannelRegistry(snapshot);
  }

  getChannels(): CompiledAuthChannel[] {
    return this.channels;
  }

  getChannelsByPriorityDesc(): CompiledAuthChannel[] {
    return [...this.channels].sort(
      (a, b) => (b.definition.priority ?? 0) - (a.definition.priority ?? 0),
    );
  }

  getChannel(idOrAlias: string | undefined | null): CompiledAuthChannel | undefined {
    if (!idOrAlias || typeof idOrAlias !== "string") {
      return undefined;
    }
    return this.byIdOrAlias.get(idOrAlias.trim().toLowerCase());
  }

  hasChannel(idOrAlias: string | undefined | null): boolean {
    return this.getChannel(idOrAlias) !== undefined;
  }

  resolveChannelId(idOrAlias: string): string {
    const found = this.getChannel(idOrAlias);
    return found ? found.channelId : idOrAlias;
  }

  toLegacyAuthMode(idOrAlias: string): AuthMode {
    const found = this.getChannel(idOrAlias);
    if (!found) {
      return idOrAlias;
    }
    return found.legacyId ?? found.channelId;
  }

  matchesChannel(modeA: string | undefined | null, modeB: string | undefined | null): boolean {
    if (!modeA || !modeB) {
      return false;
    }
    const normA = this.resolveChannelId(modeA.trim()).toLowerCase();
    const normB = this.resolveChannelId(modeB.trim()).toLowerCase();
    return normA === normB;
  }

  matchEndpoint(line: string): CompiledAuthChannel | undefined {
    for (const ch of this.getChannelsByPriorityDesc()) {
      for (const re of ch.endpointRegexes) {
        if (re.test(line)) {
          return ch;
        }
      }
    }
    return undefined;
  }

  matchLogAuthMethod(rawMethod: string): CompiledAuthChannel | undefined {
    const lower = rawMethod.trim().toLowerCase();
    if (!lower) {
      return undefined;
    }
    for (const ch of this.getChannelsByPriorityDesc()) {
      if (ch.logAuthMethodValues.has(lower)) {
        return ch;
      }
    }
    for (const ch of this.getChannelsByPriorityDesc()) {
      for (const val of ch.logAuthMethodValues) {
        if (val.length >= 3 && lower.includes(val)) {
          return ch;
        }
      }
    }
    return undefined;
  }

  matchSettingsAuthType(rawType: unknown): CompiledAuthChannel | undefined {
    if (typeof rawType !== "string") {
      return undefined;
    }
    const lower = rawType.trim().toLowerCase();
    if (!lower) {
      return undefined;
    }
    for (const ch of this.getChannelsByPriorityDesc()) {
      for (const pat of ch.settingsAuthTypePatterns) {
        if (pat && lower.includes(pat)) {
          return ch;
        }
      }
    }
    return undefined;
  }

  matchErrorText(errorText: string): CompiledAuthChannel | undefined {
    let best: CompiledAuthChannel | undefined;
    let bestHits = 0;
    let bestPriority = -Infinity;

    for (const ch of this.channels) {
      let hits = 0;
      for (const re of ch.errorSignatureRegexes) {
        if (re.test(errorText)) {
          hits += 1;
        }
      }
      if (hits > 0) {
        const prio = ch.definition.priority ?? 0;
        if (hits > bestHits || (hits === bestHits && prio > bestPriority)) {
          best = ch;
          bestHits = hits;
          bestPriority = prio;
        }
      }
    }
    return best;
  }

  checkEnvPresence(channel: CompiledAuthChannel, env: NodeJS.ProcessEnv): boolean {
    for (const key of channel.envPresenceKeys) {
      const val = env[key];
      if (channel.envTrueOnlyKeys.has(key)) {
        if (isTruthyEnv(val)) {
          return true;
        }
      } else if (isNonEmptyEnv(val)) {
        return true;
      }
    }
    return false;
  }

  getMatchedEnvConflicts(channel: CompiledAuthChannel, env: NodeJS.ProcessEnv): string[] {
    const hits: string[] = [];
    for (const key of channel.envConflictKeys) {
      if (isNonEmptyEnv(env[key])) {
        hits.push(key);
      }
    }
    return hits;
  }
}

let cachedDefaultRegistry: ChannelRegistry | null = null;

export function loadBundledChannelRegistry(snapshotsDir?: string): ChannelRegistry {
  if (!snapshotsDir && cachedDefaultRegistry) {
    return cachedDefaultRegistry;
  }
  const dir = snapshotsDir ?? getSnapshotsDir();
  try {
    const raw = readFileSync(join(dir, "channels.json"), "utf8");
    const parsed = JSON.parse(raw) as ChannelsSnapshot;
    const reg = new ChannelRegistry(parsed);
    if (!snapshotsDir) {
      cachedDefaultRegistry = reg;
    }
    return reg;
  } catch {
    return new ChannelRegistry({
      schema_version: "1.0.0",
      channels: [],
    });
  }
}

export async function loadChannelRegistry(client?: SnapshotClient): Promise<ChannelRegistry> {
  if (!client) {
    return loadBundledChannelRegistry();
  }
  try {
    const snap = await client.get("channels");
    return new ChannelRegistry(snap.data);
  } catch {
    return loadBundledChannelRegistry();
  }
}
