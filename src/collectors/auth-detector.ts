import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AuthContext, AuthMode } from "../types.js";

export interface DetectAuthContextOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  geminiSettingsPath?: string;
  agySettingsPath?: string;
  oauthCredsPath?: string;
  adcPath?: string;
}

function mapSelectedAuthType(raw: unknown): AuthMode | null {
  if (typeof raw !== "string") {
    return null;
  }
  const lower = raw.trim().toLowerCase();
  if (!lower) {
    return null;
  }
  if (lower.includes("oauth")) {
    return "google_oauth";
  }
  if (lower.includes("api-key") || lower.includes("api_key") || lower === "gemini-api-key") {
    return "api_key";
  }
  if (
    lower.includes("vertex") ||
    lower.includes("adc") ||
    lower.includes("compute") ||
    lower.includes("gcp")
  ) {
    return "gcp_adc";
  }
  return null;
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

/**
 * Readonly detector for local Google Auth / GCP ADC / API Key contexts.
 * PRIVACY RED LINE:
 * - Credential files (oauth_creds.json, application_default_credentials.json) are ONLY checked via existsSync.
 * - NEVER reads, parses, or logs credential file contents or env var values.
 */
export async function detectAuthContext(
  options?: DetectAuthContextOptions,
): Promise<AuthContext> {
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;

  const oauthCredsPath =
    options?.oauthCredsPath ?? join(home, ".gemini", "oauth_creds.json");
  const adcPath =
    options?.adcPath ??
    join(home, ".config", "gcloud", "application_default_credentials.json");
  const geminiSettingsPath =
    options?.geminiSettingsPath ?? join(home, ".gemini", "settings.json");
  const agySettingsPath =
    options?.agySettingsPath ??
    join(home, ".gemini", "antigravity-cli", "settings.json");

  // Boolean existence checks only — NEVER read credential files or env values
  const hasGeminiApiKey = Boolean(env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length > 0);
  const hasGcpProject = Boolean(
    env.GOOGLE_CLOUD_PROJECT && env.GOOGLE_CLOUD_PROJECT.trim().length > 0,
  );
  const hasGacEnv = Boolean(
    env.GOOGLE_APPLICATION_CREDENTIALS &&
      env.GOOGLE_APPLICATION_CREDENTIALS.trim().length > 0,
  );
  const hasOauthCredsFile = existsSync(oauthCredsPath);
  const hasAdcFile = existsSync(adcPath);

  const [geminiSettings, agySettings] = await Promise.all([
    readSafeJsonObject(geminiSettingsPath),
    readSafeJsonObject(agySettingsPath),
  ]);

  let selectedAuthMode: AuthMode | null = null;
  if (geminiSettings) {
    const security = geminiSettings["security"];
    if (security && typeof security === "object" && !Array.isArray(security)) {
      const auth = (security as Record<string, unknown>)["auth"];
      if (auth && typeof auth === "object" && !Array.isArray(auth)) {
        selectedAuthMode = mapSelectedAuthType(
          (auth as Record<string, unknown>)["selectedType"],
        );
      }
    }
  }

  const hasAgyGcpConfig = Boolean(
    agySettings && "gcp" in agySettings && agySettings["gcp"] != null,
  );

  const detectedSet = new Set<AuthMode>();
  if (hasOauthCredsFile || selectedAuthMode === "google_oauth") {
    detectedSet.add("google_oauth");
  }
  if (hasAdcFile || hasGacEnv || hasGcpProject || hasAgyGcpConfig || selectedAuthMode === "gcp_adc") {
    detectedSet.add("gcp_adc");
  }
  if (hasGeminiApiKey || selectedAuthMode === "api_key") {
    detectedSet.add("api_key");
  }

  const detectedModes: AuthMode[] = (["google_oauth", "gcp_adc", "api_key"] as const).filter(
    (m) => detectedSet.has(m),
  );

  let activeAuthMode: AuthMode = "unknown";
  if (hasGeminiApiKey) {
    activeAuthMode = "api_key";
  } else if (selectedAuthMode) {
    activeAuthMode = selectedAuthMode;
  } else if (hasGacEnv || hasGcpProject || hasAgyGcpConfig) {
    activeAuthMode = "gcp_adc";
  } else if (hasOauthCredsFile) {
    activeAuthMode = "google_oauth";
  } else if (hasAdcFile) {
    activeAuthMode = "gcp_adc";
  }

  const hasMixedAuth = detectedModes.length > 1;
  const isolationNote = hasMixedAuth
    ? `Mixed auth contexts detected (${detectedModes.join(", ")}). Active mode inferred as ${activeAuthMode}; Google OAuth and GCP ADC quotas/credentials are isolated—verify active auth before attributing 429/401 errors.`
    : activeAuthMode !== "unknown"
      ? `Single auth context detected (${activeAuthMode}); no cross-auth mixing.`
      : "No local auth credentials or env flags detected (active_auth_mode: unknown).";

  return {
    active_auth_mode: activeAuthMode,
    detected_modes: detectedModes,
    has_mixed_auth: hasMixedAuth,
    isolation_note: isolationNote,
  };
}
