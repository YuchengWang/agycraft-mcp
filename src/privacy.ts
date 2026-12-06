import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getSaltFilePath } from "./paths.js";
import type { AuthMode, RequestedModelTier, SessionKind } from "./types.js";

export type { RequestedModelTier, SessionKind };

/**
 * Strict numeric/metadata whitelist for local usage telemetry.
 * PRIVACY RED LINE: NEVER add prompts, code, file paths, project names, emails, or account IDs.
 */
export interface UsageRecord {
  v: 1;
  ts: string;
  provider: "google" | "antigravity" | "anthropic" | "openai" | "other";
  product: "agy" | "gemini-cli" | "claude-code" | "codex" | "api" | "web";
  session_hash: string;
  model: string;
  input_tokens: number;
  cache_read_tokens?: number;
  output_tokens: number;
  thinking_tokens?: number;
  context_used_pct: number | null;
  tool_calls: number;
  turn_index: number;
  error_code: string | null;
  project_hash?: string | null;
  auth_mode?: AuthMode;
  data_quality?: "exact" | "estimated_from_cli_log";
  session_kind?: SessionKind | null;
  parent_session_hash?: string | null;
  subagent_type?: string | null;
  requested_model_tier?: RequestedModelTier | null;
}

export const USAGE_RECORD_WHITELIST_KEYS = [
  "v",
  "ts",
  "provider",
  "product",
  "session_hash",
  "model",
  "input_tokens",
  "cache_read_tokens",
  "output_tokens",
  "thinking_tokens",
  "context_used_pct",
  "tool_calls",
  "turn_index",
  "error_code",
  "project_hash",
  "auth_mode",
  "data_quality",
  "session_kind",
  "parent_session_hash",
  "subagent_type",
  "requested_model_tier",
] as const;

const ALLOWED_PROVIDERS = new Set(["google", "antigravity", "anthropic", "openai", "other"]);
const ALLOWED_PRODUCTS = new Set(["agy", "gemini-cli", "claude-code", "codex", "api", "web"]);
const ALLOWED_AUTH_MODES = new Set<AuthMode>([
  "google_oauth",
  "gcp_adc",
  "api_key",
  "unknown",
]);
const ALLOWED_SESSION_KINDS = new Set<SessionKind>([
  "parent",
  "user_subagent",
  "agy_monitor",
  "agy_checkpoint",
]);
const ALLOWED_MODEL_TIERS = new Set<RequestedModelTier>([
  "inherit",
  "omitted",
  "flash",
  "flash_lite",
  "pro",
  "unknown",
]);
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_:-]{1,48}$/;
const SAFE_SUBAGENT_TYPE_RE = /^[a-zA-Z0-9_-]{1,32}$/;

const cachedSalts = new Map<string, string>();

export async function getOrCreateLocalSalt(
  saltPath = getSaltFilePath(),
): Promise<string> {
  const key = resolve(saltPath);
  const cached = cachedSalts.get(key);
  if (cached) {
    return cached;
  }
  try {
    const existing = (await readFile(key, "utf8")).trim();
    if (existing.length >= 16) {
      cachedSalts.set(key, existing);
      return existing;
    }
  } catch {
    // Salt file does not exist yet
  }
  const fresh = randomBytes(16).toString("hex");
  await mkdir(dirname(key), { recursive: true });
  await writeFile(key, fresh, { mode: 0o600 });
  cachedSalts.set(key, fresh);
  return fresh;
}

export function resetSaltCache(saltPath?: string): void {
  if (saltPath !== undefined) {
    cachedSalts.delete(resolve(saltPath));
  } else {
    cachedSalts.clear();
  }
}

export function hashSessionId(rawSessionId: string, salt: string): string {
  return createHash("sha256")
    .update(`${salt}:${rawSessionId}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * One-way irreversible hash for workspace/project directory paths.
 * Never persists or returns the raw workspace path.
 */
export function hashProjectPath(workspaceDir: string, salt: string): string {
  return createHash("sha256")
    .update(`${salt}:${resolve(workspaceDir)}`)
    .digest("hex")
    .slice(0, 12);
}

function clampNonNegativeInt(val: unknown): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n) || n < 0) {
    return 0;
  }
  return Math.floor(n);
}

function clampPct(val: unknown): number | null {
  if (val === null || val === undefined || val === "") {
    return null;
  }
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) {
    return null;
  }
  return Math.round(Math.min(100, Math.max(0, n)) * 10) / 10;
}

export function sanitizeModelName(raw: unknown): string {
  if (typeof raw !== "string") {
    return "unknown";
  }
  const trimmed = raw.trim().replace(/@\d{8}$/, "");
  // Reject anything that looks like a file path, email, or prompt text
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    trimmed.includes(" ") ||
    !SAFE_MODEL_RE.test(trimmed)
  ) {
    return "unknown";
  }
  return trimmed;
}

export function sanitizeErrorCode(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const str = String(raw).trim().toUpperCase();
  if (SAFE_ERROR_CODE_RE.test(str)) {
    return str;
  }
  // Extract standard HTTP status code if embedded
  const httpMatch = str.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
  if (httpMatch?.[1]) {
    return httpMatch[1];
  }
  return "UNKNOWN_ERROR";
}

export function sanitizeAuthMode(raw: unknown): AuthMode {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase() as AuthMode;
    if (ALLOWED_AUTH_MODES.has(normalized)) {
      return normalized;
    }
  }
  return "unknown";
}

export function sanitizeSessionKind(raw: unknown): SessionKind | null {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase() as SessionKind;
    if (ALLOWED_SESSION_KINDS.has(normalized)) {
      return normalized;
    }
  }
  return null;
}

export function sanitizeSubagentType(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("@") ||
    trimmed.includes(" ") ||
    !SAFE_SUBAGENT_TYPE_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed.toLowerCase();
}

export function sanitizeRequestedModelTier(
  raw: unknown,
): RequestedModelTier | null {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase() as RequestedModelTier;
    if (ALLOWED_MODEL_TIERS.has(normalized)) {
      return normalized;
    }
  }
  return null;
}

function sanitizeParentSessionHash(
  rawHash: unknown,
  rawParentId: unknown,
  salt: string,
): string | null {
  if (typeof rawHash === "string") {
    const trimmedHash = rawHash.trim();
    if (/^[a-f0-9]{8,16}$/.test(trimmedHash)) {
      return trimmedHash;
    }
    if (trimmedHash.length > 0) {
      return hashSessionId(trimmedHash, salt);
    }
  }
  if (typeof rawParentId === "string" && rawParentId.trim().length > 0) {
    return hashSessionId(rawParentId.trim(), salt);
  }
  return null;
}

function sanitizeIsoTimestamp(raw: unknown): string {
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Strictly constructs a whitelisted UsageRecord from an arbitrary AGY hook / statusline payload.
 * Any non-whitelisted field (prompt, response, code, file_path, project, workspace_dir, cwd, email, api_key, etc.)
 * is silently dropped and never serialized.
 * If workspace_dir or cwd is supplied, it is immediately hashed into project_hash and the original path is discarded.
 */
export function sanitizeUsagePayload(
  raw: Record<string, unknown>,
  salt: string,
): UsageRecord {
  const ctx =
    raw.context_window && typeof raw.context_window === "object"
      ? (raw.context_window as Record<string, unknown>)
      : {};

  const providerRaw =
    typeof raw.provider === "string" ? raw.provider.toLowerCase() : "antigravity";
  const provider: UsageRecord["provider"] = ALLOWED_PROVIDERS.has(providerRaw)
    ? (providerRaw as UsageRecord["provider"])
    : "antigravity";

  const productRaw =
    typeof raw.product === "string" ? raw.product.toLowerCase() : "agy";
  const product: UsageRecord["product"] = ALLOWED_PRODUCTS.has(productRaw)
    ? (productRaw as UsageRecord["product"])
    : "agy";

  const sessionSource =
    typeof raw.session_hash === "string" && /^[a-f0-9]{8,16}$/.test(raw.session_hash)
      ? raw.session_hash
      : hashSessionId(
          typeof raw.session_hash === "string" && raw.session_hash.trim().length > 0
            ? raw.session_hash.trim()
            : typeof raw.session_id === "string" && raw.session_id.trim().length > 0
              ? raw.session_id.trim()
              : typeof raw.conversation_id === "string" && raw.conversation_id.trim().length > 0
                ? raw.conversation_id.trim()
                : "default-session",
          salt,
        );

  let projectHash: string | null = null;
  if (typeof raw.project_hash === "string" && /^[a-f0-9]{8,16}$/.test(raw.project_hash)) {
    projectHash = raw.project_hash;
  } else if (typeof raw.workspace_dir === "string" && raw.workspace_dir.trim().length > 0) {
    projectHash = hashProjectPath(raw.workspace_dir.trim(), salt);
  } else if (typeof raw.cwd === "string" && raw.cwd.trim().length > 0) {
    projectHash = hashProjectPath(raw.cwd.trim(), salt);
  }

  const inputTokens = clampNonNegativeInt(
    raw.input_tokens ?? ctx.input_tokens ?? raw.prompt_tokens ?? 0,
  );
  const cacheReadTokens = clampNonNegativeInt(
    raw.cache_read_tokens ??
      ctx.cache_read_tokens ??
      raw.cached_content_token_count ??
      0,
  );
  const outputTokens = clampNonNegativeInt(
    raw.output_tokens ?? ctx.output_tokens ?? raw.completion_tokens ?? 0,
  );
  const thinkingTokens = clampNonNegativeInt(
    raw.thinking_tokens ?? ctx.thinking_tokens ?? raw.thoughts_token_count ?? 0,
  );
  const contextUsedPct = clampPct(
    raw.context_used_pct ?? ctx.used_pct ?? ctx.context_used_pct ?? null,
  );

  // Build strictly whitelisted object with exact keys
  return {
    v: 1,
    ts: sanitizeIsoTimestamp(raw.ts ?? raw.timestamp),
    provider,
    product,
    session_hash: sessionSource,
    model: sanitizeModelName(raw.model ?? ctx.model),
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    output_tokens: outputTokens,
    thinking_tokens: thinkingTokens,
    context_used_pct: contextUsedPct,
    tool_calls: clampNonNegativeInt(raw.tool_calls ?? 0),
    turn_index: clampNonNegativeInt(raw.turn_index ?? 0),
    error_code: sanitizeErrorCode(raw.error_code ?? raw.status_code ?? null),
    project_hash: projectHash,
    auth_mode: sanitizeAuthMode(raw.auth_mode),
    data_quality:
      raw.data_quality === "estimated_from_cli_log"
        ? "estimated_from_cli_log"
        : "exact",
    session_kind: sanitizeSessionKind(raw.session_kind),
    parent_session_hash: sanitizeParentSessionHash(
      raw.parent_session_hash,
      raw.parent_session_id,
      salt,
    ),
    subagent_type: sanitizeSubagentType(raw.subagent_type),
    requested_model_tier: sanitizeRequestedModelTier(raw.requested_model_tier),
  };
}
