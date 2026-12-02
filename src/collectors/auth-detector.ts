import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AuthContext, AuthMode, ChannelsSnapshot } from "../types.js";
import {
  ChannelRegistry,
  loadBundledChannelRegistry,
  type CompiledAuthChannel,
} from "./channel-registry.js";
import { collectCliLogSignals, type CliLogAuthEvent } from "./cli-log.js";

export interface DetectAuthContextOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  geminiSettingsPath?: string;
  agySettingsPath?: string;
  oauthCredsPath?: string;
  adcPath?: string;
  cliLogDir?: string | null;
  cliLogEvents?: CliLogAuthEvent[];
  nowMs?: number;
  registry?: ChannelRegistry;
  channelsSnapshot?: ChannelsSnapshot;
}

async function readSafeJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or malformed settings file
  }
  return null;
}

function expandHomePath(pattern: string, home: string): string {
  if (pattern.startsWith("~/")) {
    return join(home, pattern.slice(2));
  }
  return pattern;
}

function resolveLocalConfigPath(
  pattern: string,
  home: string,
  oauthOverride?: string,
  adcOverride?: string,
): string {
  if (oauthOverride && pattern.endsWith("oauth_creds.json")) {
    return oauthOverride;
  }
  if (adcOverride && pattern.endsWith("application_default_credentials.json")) {
    return adcOverride;
  }
  return expandHomePath(pattern, home);
}

function hasNonEmptySettingsKey(
  settings: Record<string, unknown> | null,
  key: string,
): boolean {
  if (!settings) {
    return false;
  }
  const val = settings[key];
  return Boolean(
    val &&
      (typeof val !== "object" ||
        (!Array.isArray(val) && Object.keys(val as Record<string, unknown>).length > 0)),
  );
}

/**
 * Readonly detector for local Auth Channels (OAuth / Vertex ADC / AI Studio Key / Express / Custom).
 * PRIVACY RED LINE:
 * - Credential files (oauth_creds.json, application_default_credentials.json, etc.) are ONLY checked via existsSync.
 * - NEVER reads, parses, or logs credential file contents or env var values.
 * - 100% data-driven by ChannelRegistry (zero hardcoded auth channel if/else branches).
 */
export async function detectAuthContext(
  options?: DetectAuthContextOptions,
): Promise<AuthContext> {
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const nowMs = options?.nowMs ?? Date.now();
  const registry =
    options?.registry ??
    (options?.channelsSnapshot
      ? ChannelRegistry.fromSnapshot(options.channelsSnapshot)
      : loadBundledChannelRegistry());

  const geminiSettingsPath =
    options?.geminiSettingsPath ?? join(home, ".gemini", "settings.json");
  const agySettingsPath =
    options?.agySettingsPath ??
    join(home, ".gemini", "antigravity-cli", "settings.json");
  const oauthCredsPath =
    options?.oauthCredsPath ?? join(home, ".gemini", "oauth_creds.json");
  const adcPath =
    options?.adcPath ??
    join(home, ".config", "gcloud", "application_default_credentials.json");
  const hasDefaultOauthCredsFile = existsSync(oauthCredsPath);
  const hasDefaultAdcFile = existsSync(adcPath);

  const [geminiSettings, agySettings] = await Promise.all([
    readSafeJsonObject(geminiSettingsPath),
    readSafeJsonObject(agySettingsPath),
  ]);

  let selectedChannel: CompiledAuthChannel | undefined;
  if (geminiSettings) {
    const security = geminiSettings["security"];
    if (security && typeof security === "object" && !Array.isArray(security)) {
      const auth = (security as Record<string, unknown>)["auth"];
      if (auth && typeof auth === "object" && !Array.isArray(auth)) {
        selectedChannel = registry.matchSettingsAuthType(
          (auth as Record<string, unknown>)["selectedType"],
        );
      }
    }
  }

  // Optional Stage 1: runtime cli-*.log events (last 12h) when cliLogDir or cliLogEvents provided
  let runtimeChannel: CompiledAuthChannel | undefined;
  const runtimeEvents =
    options?.cliLogEvents ??
    (options?.cliLogDir
      ? (
          await collectCliLogSignals({
            cliLogDir: options.cliLogDir,
            nowMs,
            registry,
          })
        ).authEvents
      : []);
  if (runtimeEvents.length > 0) {
    const maxStaleMs = 12 * 3600_000;
    for (let i = runtimeEvents.length - 1; i >= 0; i -= 1) {
      const ev = runtimeEvents[i]!;
      if (ev.tsMs <= nowMs && nowMs - ev.tsMs <= maxStaleMs) {
        const ch = registry.getChannel(ev.authMode);
        if (ch) {
          runtimeChannel = ch;
          break;
        }
      }
    }
  }

  const channelsInOrder = registry.getChannels();
  const channelsByPriority = registry.getChannelsByPriorityDesc();

  const envHitSet = new Set<string>();
  const fileHitSet = new Set<string>();
  const agyConfigHitSet = new Set<string>();
  const detectedChannelIds: string[] = [];
  const envConflicts: Record<string, string[]> = {};

  for (const ch of channelsInOrder) {
    const hasEnv = registry.checkEnvPresence(ch, env);
    const hasFile = ch.localConfigFiles.some((p) => {
      const targetPath = resolveLocalConfigPath(p, home, oauthCredsPath, adcPath);
      if (targetPath === oauthCredsPath) {
        return hasDefaultOauthCredsFile;
      }
      if (targetPath === adcPath) {
        return hasDefaultAdcFile;
      }
      return existsSync(targetPath);
    });
    const hasAgyKey = ch.agySettingsKeys.some((k) =>
      hasNonEmptySettingsKey(agySettings, k),
    );
    const hasSelected = selectedChannel?.channelId === ch.channelId;
    const hasRuntime = runtimeChannel?.channelId === ch.channelId;

    if (hasEnv) {
      envHitSet.add(ch.channelId);
    }
    if (hasFile) {
      fileHitSet.add(ch.channelId);
    }
    if (hasAgyKey) {
      agyConfigHitSet.add(ch.channelId);
    }

    if (hasEnv || hasFile || hasAgyKey || hasSelected || hasRuntime) {
      detectedChannelIds.push(ch.channelId);
      const conflicts = registry.getMatchedEnvConflicts(ch, env);
      if (conflicts.length > 0) {
        envConflicts[ch.channelId] = conflicts;
      }
    }
  }

  // Precedence: L1 runtime cli-*.log > L2 env (priority desc) > AGY settings key > Gemini selectedType > L3 local credential files
  let activeChannelId: string = "unknown";
  if (runtimeChannel) {
    activeChannelId = runtimeChannel.channelId;
  } else {
    const envWinner = channelsByPriority.find((ch) => envHitSet.has(ch.channelId));
    if (envWinner) {
      activeChannelId = envWinner.channelId;
    } else {
      const agyWinner = channelsByPriority.find((ch) => agyConfigHitSet.has(ch.channelId));
      if (agyWinner) {
        activeChannelId = agyWinner.channelId;
      } else if (selectedChannel) {
        activeChannelId = selectedChannel.channelId;
      } else {
        const fileWinner = channelsInOrder.find((ch) => fileHitSet.has(ch.channelId));
        if (fileWinner) {
          activeChannelId = fileWinner.channelId;
        }
      }
    }
  }

  const activeAuthMode: AuthMode =
    activeChannelId === "unknown" ? "unknown" : registry.toLegacyAuthMode(activeChannelId);
  const detectedModes: AuthMode[] = detectedChannelIds.map((id) =>
    registry.toLegacyAuthMode(id),
  );

  const hasMixedAuth = detectedChannelIds.length > 1;
  const isolationNote = hasMixedAuth
    ? `Mixed auth contexts detected (${detectedModes.join(", ")}). Active mode inferred as ${activeAuthMode}; auth channel quotas and credentials are isolated—verify active auth before attributing 429/401/403 errors.`
    : activeAuthMode !== "unknown"
      ? `Single auth context detected (${activeAuthMode}); no cross-auth mixing.`
      : "No local auth credentials or env flags detected (active_auth_mode: unknown).";

  return {
    active_auth_mode: activeAuthMode,
    detected_modes: detectedModes,
    has_mixed_auth: hasMixedAuth,
    isolation_note: isolationNote,
    active_channel_id: activeChannelId,
    detected_channels: detectedChannelIds,
    ...(Object.keys(envConflicts).length > 0 ? { env_conflicts: envConflicts } : {}),
  };
}
