import type { UsageRecord } from "../collectors/agy-hook.js";
import {
  ChannelRegistry,
  loadBundledChannelRegistry,
} from "../collectors/channel-registry.js";
import {
  getLocalizedBehavior,
  localizeDiagnosisEntry,
  type SupportedLocale,
} from "../i18n.js";
import type {
  AuthContext,
  AuthMode,
  ChannelsSnapshot,
  DiagnosisCommand,
  DiagnosisEntry,
  StatusSnapshot,
} from "../types.js";
import {
  applyChannelPrescription,
  findChannelVariant,
  isEntryApplicableToChannel,
  resolveErrorAuthChannel,
  type AuthChannelAnalysis,
} from "./channel-diagnosis.js";

export interface DiagnosisResult {
  matched: boolean;
  domain: string;
  diagnosis_id: string;
  title: string;
  confidence: "high" | "medium" | "low";
  attribution: string;
  root_cause: string;
  steps: string[];
  commands: DiagnosisCommand[];
  verify_command: string;
  dont_dos: string[];
  deep_link: string;
  official_source_url: string | null;
  upstream_status: string;
  extracted_signals: {
    http_status: string | null;
    retry_delay: string | null;
    quota_metric: string | null;
  };
  auth_channel_analysis?: AuthChannelAnalysis;
}

interface PatternRule {
  id: string;
  domain: string;
  regex: RegExp;
  fallback: DiagnosisEntry;
}

const EXTERNAL_GCP_DATA_PLANE_403_RE =
  /\bbigquery\b|Access\s+Denied:\s*BigQuery|bigquery\.tables\.|BigQuery\s+job\s+failed|Access\s+Denied:\s*(?:Table|Dataset)|\b(?:dataset|table)\b.*\b(?:permission|denied|403|not\s+found)\b|gs:\/\/|storage\.objects\.|pubsub\.topics\.|compute\.instances\./i;

const MODEL_AUTH_CONFLICT_RE =
  /cloudaicompanion|generativelanguage|aiplatform|gemini|antigravity|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID|GEMINI_API_KEY|GOOGLE_CLOUD_PROJECT/i;

function isExternalGcpDataPlane403(text: string): boolean {
  return (
    EXTERNAL_GCP_DATA_PLANE_403_RE.test(text) &&
    !MODEL_AUTH_CONFLICT_RE.test(text)
  );
}

const SPECIFIC_GCP_RULE_IDS = new Set([
  "gcp-vertex-api-disabled",
  "gcp-adc-expired",
  "gcp-vertex-iam-or-location",
  "gcp-vpc-sc-blocked",
]);

const BUILTIN_RULES: PatternRule[] = [
  {
    id: "weekly-cap",
    domain: "quota",
    regex:
      /weekly\s*(?:cap|limit)|WEEKLY_LIMIT_EXCEEDED|5-?hour|rolling\s*(?:5h|7d)|reached\s+your\s+usage\s+limit/i,
    fallback: {
      id: "weekly-cap",
      slug: "weekly-cap",
      provider: "antigravity",
      route_provider: "agy",
      domain: "quota",
      title: "Shared 5h / 7d Weekly Quota Cap Reached",
      severity: "high",
      products: ["agy", "cli", "web"],
      error_codes: ["429", "WEEKLY_LIMIT_EXCEEDED", "RATE_LIMIT_EXCEEDED"],
      error_patterns: ["weekly limit", "5-hour", "Try again later", "reached your usage limit"],
      root_cause:
        "You have exhausted the shared 5-hour or 7-day rolling quota bucket across Antigravity / Gemini CLI.",
      steps: [
        "Check `get_ecosystem_status` for local 5h/7d rolling window estimates and the official AGY/CLI quota UI for authoritative remaining %.",
        "Switch to a lighter model (Gemini 4 Hydrogen or Gemini 3.8 Flash) or run `/compact` to reduce per-turn token burn.",
      ],
      commands: [
        { label: "Switch Gemini CLI to Flash", os: "all", command: "gemini --model gemini-3.8-flash" },
      ],
      verify_command: "gemini --version && npx agycraft-mcp doctor",
      dont_dos: [
        "Do NOT hammer retry in a tight loop while capped.",
      ],
      deep_link: "https://modelcraft.dev/fix/quota/weekly-cap",
    },
  },
  {
    id: "429-desync",
    domain: "quota",
    regex: /\b429\b|RESOURCE_EXHAUSTED|quotaMetric|limit:\s*0|rate\s*limit/i,
    fallback: {
      id: "429-desync",
      slug: "429-desync",
      provider: "antigravity",
      route_provider: "agy",
      domain: "quota",
      title: "429 RESOURCE_EXHAUSTED / Quota Desync or Shared Bucket Cap",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["429", "RESOURCE_EXHAUSTED"],
      error_patterns: ["429", "RESOURCE_EXHAUSTED", "limit: 0"],
      root_cause:
        "Either the shared 5h/7d quota bucket is exhausted, or local account/billing state is desynced (showing high remaining % while returning 429 or limit: 0).",
      steps: [
        "Compare local 5h token consumption against the error to separate real cap vs entitlement/billing desync.",
        "If desynced: run Reset Onboarding in Antigravity or verify Google Cloud Billing / AI Pro subscription binding.",
        "If real cap: switch to Gemini 4 Hydrogen or Gemini 3.8 Flash, run `/compact`, and wait for the rolling 5h window relief.",
      ],
      commands: [
        { label: "Run local preflight doctor", os: "all", command: "npx agycraft-mcp doctor" },
        { label: "Switch Gemini CLI to lighter Flash model", os: "all", command: "gemini --model gemini-3.8-flash" },
      ],
      verify_command: "gemini --version && npx agycraft-mcp doctor",
      dont_dos: [
        "Do NOT hammer retry in a tight loop — repeated 429 bursts can trigger automated abuse cooldowns.",
        "Do NOT rotate multiple personal API keys to bypass free-tier limits.",
      ],
      deep_link: "https://modelcraft.dev/fix/quota/429-desync",
    },
  },
  {
    id: "gcp-vertex-api-disabled",
    domain: "auth",
    regex:
      /\bSERVICE_DISABLED\b|aiplatform\.googleapis\.com.*(?:has\s+not\s+been\s+used|disabled)|cloudaicompanion\.googleapis\.com.*(?:has\s+not\s+been\s+used|disabled)|Vertex\s+AI\s+API\s+has\s+not\s+been\s+used/i,
    fallback: {
      id: "gcp-vertex-api-disabled",
      slug: "gcp-vertex-api-disabled",
      provider: "google",
      route_provider: "google",
      domain: "auth",
      title: "GCP Vertex AI / Companion API Disabled (SERVICE_DISABLED)",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["403", "PERMISSION_DENIED", "SERVICE_DISABLED"],
      error_patterns: [
        "SERVICE_DISABLED",
        "aiplatform.googleapis.com",
        "cloudaicompanion.googleapis.com",
        "Vertex AI API has not been used",
      ],
      root_cause:
        "The target GCP project does not have the Vertex AI API (`aiplatform.googleapis.com`) or Gemini Code Assist API (`cloudaicompanion.googleapis.com`) enabled.",
      steps: [
        "Enable `aiplatform.googleapis.com` on your active `GOOGLE_CLOUD_PROJECT`.",
        "If using Gemini CLI / Code Assist enterprise seats, also enable `cloudaicompanion.googleapis.com` as needed.",
        "Wait 1-2 minutes for GCP service enablement propagation, then retry.",
      ],
      commands: [
        {
          label: "Enable Vertex AI API",
          os: "all",
          command:
            "gcloud services enable aiplatform.googleapis.com --project=${GOOGLE_CLOUD_PROJECT:-your-gcp-project-id}",
        },
        {
          label: "Enable Gemini Code Assist API (if needed)",
          os: "all",
          command:
            "gcloud services enable cloudaicompanion.googleapis.com --project=${GOOGLE_CLOUD_PROJECT:-your-gcp-project-id}",
        },
      ],
      verify_command:
        "gcloud services list --enabled --filter=\"config.name:(aiplatform.googleapis.com OR cloudaicompanion.googleapis.com)\"",
      dont_dos: [
        "Do NOT switch to an unrelated personal API key to work around a disabled project API.",
      ],
      deep_link: "https://modelcraft.dev/fix/auth/gcp-vertex-api-disabled",
    },
  },
  {
    id: "gcp-adc-expired",
    domain: "auth",
    regex:
      /\binvalid_grant\b|reauth\s+related\s+error|Refreshing\s+credentials\s+failed|Getting\s+metadata\s+from\s+plugin\s+failed|application-default\s+login/i,
    fallback: {
      id: "gcp-adc-expired",
      slug: "gcp-adc-expired",
      provider: "google",
      route_provider: "google",
      domain: "auth",
      title: "GCP Application Default Credentials (ADC) Expired / Reauth Required",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["401", "403", "UNAUTHENTICATED", "invalid_grant"],
      error_patterns: [
        "invalid_grant",
        "reauth related error",
        "Refreshing credentials failed",
        "Getting metadata from plugin failed",
        "application-default login",
      ],
      root_cause:
        "Local Google Application Default Credentials (ADC) or OAuth refresh token has expired, been revoked, or `GOOGLE_APPLICATION_CREDENTIALS` points to an invalid/stale credential file.",
      steps: [
        "Re-authenticate Application Default Credentials via `gcloud auth application-default login`.",
        "Check whether `GOOGLE_APPLICATION_CREDENTIALS` is set to a stale or deleted file path (without printing secret contents).",
      ],
      commands: [
        {
          label: "Refresh Application Default Credentials",
          os: "all",
          command: "gcloud auth application-default login",
        },
        {
          label: "Check GOOGLE_APPLICATION_CREDENTIALS path existence",
          os: "unix",
          command: "test -n \"$GOOGLE_APPLICATION_CREDENTIALS\" && ls -l \"$GOOGLE_APPLICATION_CREDENTIALS\" || echo \"unset\"",
        },
      ],
      verify_command: "gcloud auth application-default print-access-token >/dev/null && echo OK",
      dont_dos: [
        "Do NOT read, print, or paste raw service account JSON keys or OAuth refresh tokens.",
      ],
      deep_link: "https://modelcraft.dev/fix/auth/gcp-adc-expired",
    },
  },
  {
    id: "gcp-vertex-iam-or-location",
    domain: "auth",
    regex:
      /roles\/aiplatform\.user|aiplatform\.endpoints\.predict|not\s+found\s+in\s+location|Publisher\s+Model.*(?:not\s+found|permission)/i,
    fallback: {
      id: "gcp-vertex-iam-or-location",
      slug: "gcp-vertex-iam-or-location",
      provider: "google",
      route_provider: "google",
      domain: "auth",
      title: "Vertex AI IAM Role (roles/aiplatform.user) or Location Mismatch",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["403", "404", "PERMISSION_DENIED", "NOT_FOUND"],
      error_patterns: [
        "roles/aiplatform.user",
        "aiplatform.endpoints.predict",
        "not found in location",
        "Publisher Model",
      ],
      root_cause:
        "The active GCP principal lacks `roles/aiplatform.user` (which includes `aiplatform.endpoints.predict`), or `GOOGLE_CLOUD_LOCATION` points to a region where the requested Publisher Model is unavailable.",
      steps: [
        "Verify `GOOGLE_CLOUD_LOCATION` matches a supported region for the target model (e.g. `us-central1` or `global`).",
        "Confirm your user or service account has `roles/aiplatform.user` (including `aiplatform.endpoints.predict`) on the target project.",
      ],
      commands: [
        {
          label: "Set supported Vertex AI location",
          os: "unix",
          command: "export GOOGLE_CLOUD_LOCATION=us-central1",
        },
        {
          label: "Inspect project IAM policy for active account",
          os: "all",
          command:
            "gcloud projects get-iam-policy ${GOOGLE_CLOUD_PROJECT:-your-gcp-project-id} --flatten=\"bindings[].members\" --format=\"table(bindings.role,bindings.members)\"",
        },
      ],
      verify_command: "echo \"GOOGLE_CLOUD_LOCATION=${GOOGLE_CLOUD_LOCATION:-unset}\"",
      dont_dos: [
        "Do NOT grant `roles/owner` when `roles/aiplatform.user` is sufficient.",
      ],
      deep_link: "https://modelcraft.dev/fix/auth/gcp-vertex-iam-or-location",
    },
  },
  {
    id: "gcp-vpc-sc-blocked",
    domain: "network",
    regex:
      /VPC\s+Service\s+Controls|prohibited\s+by\s+organization(?:'s)?\s+policy|vpcServiceControlsUniqueIdentifier|Request\s+is\s+prohibited\s+by\s+organization/i,
    fallback: {
      id: "gcp-vpc-sc-blocked",
      slug: "gcp-vpc-sc-blocked",
      provider: "google",
      route_provider: "google",
      domain: "network",
      title: "Blocked by GCP VPC Service Controls / Organization Policy",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["403", "PERMISSION_DENIED", "VPC_SERVICE_CONTROLS"],
      error_patterns: [
        "VPC Service Controls",
        "prohibited by organization's policy",
        "vpcServiceControlsUniqueIdentifier",
        "Request is prohibited by organization",
      ],
      root_cause:
        "The request was blocked at the enterprise GCP VPC Service Controls perimeter or organization policy boundary.",
      steps: [
        "Record the `vpcServiceControlsUniqueIdentifier` (if present) from the error payload.",
        "Contact your GCP security/network administrator to review VPC-SC ingress/egress rules, or run from an authorized corporate network/perimeter.",
      ],
      commands: [
        {
          label: "Verify active gcloud account and project",
          os: "all",
          command: "gcloud config list --format=\"table(core.account,core.project)\"",
        },
      ],
      verify_command: "gcloud config get-value project",
      dont_dos: [
        "Do NOT attempt to bypass corporate VPC Service Controls with unapproved proxies or personal projects.",
      ],
      deep_link: "https://modelcraft.dev/fix/network/gcp-vpc-sc-blocked",
    },
  },
  {
    id: "403-auth-mismatch",
    domain: "auth",
    regex:
      /\b401\b|\b403\b|UNAUTHENTICATED|Permission\s*Denied|cloudaicompanion.*denied|ACCESS_TOKEN_TYPE_UNSUPPORTED|API_KEY_INVALID/i,
    fallback: {
      id: "403-auth-mismatch",
      slug: "403-auth-mismatch",
      provider: "google",
      route_provider: "google",
      domain: "auth",
      title: "401/403 Auth & Entitlement Mismatch",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["401", "403", "UNAUTHENTICATED", "PERMISSION_DENIED"],
      error_patterns: ["401", "403", "UNAUTHENTICATED", "ACCESS_TOKEN_TYPE_UNSUPPORTED"],
      root_cause:
        "Mixed authentication state (e.g., GEMINI_API_KEY colliding with GOOGLE_CLOUD_PROJECT OAuth) or stale local OAuth consent/ADC cache.",
      steps: [
        "Unset conflicting env vars so only ONE auth mode (API Key OR Google Cloud OAuth) is active.",
        "Revoke stale third-party authorization at https://myaccount.google.com/connections if OAuth is stuck.",
        "Clear local auth cache and re-authenticate cleanly.",
      ],
      commands: [
        { label: "Unset conflicting API key vars", os: "unix", command: "unset GEMINI_API_KEY GOOGLE_API_KEY" },
        { label: "Set GCP project for OAuth/Vertex", os: "unix", command: "export GOOGLE_CLOUD_PROJECT=your-gcp-project-id" },
        { label: "Refresh Application Default Credentials", os: "all", command: "gcloud auth application-default login" },
      ],
      verify_command: "gcloud auth application-default print-access-token >/dev/null && echo OK",
      dont_dos: [
        "Do NOT paste OAuth tokens or API keys into public issue trackers or MCP logs.",
        "Do NOT mix Vertex AI GOOGLE_CLOUD_PROJECT with AI Studio GEMINI_API_KEY in the same shell.",
      ],
      deep_link: "https://modelcraft.dev/fix/auth/403-auth-mismatch",
    },
  },
  {
    id: "503-504-stall",
    domain: "capacity",
    regex:
      /\b503\b|\b504\b|No\s*capacity|DEADLINE_EXCEEDED|UNAVAILABLE|antigravity-unleash\.goog|overloaded/i,
    fallback: {
      id: "503-504-stall",
      slug: "503-504-stall",
      provider: "google",
      route_provider: "google",
      domain: "capacity",
      title: "503 No Capacity / 504 DEADLINE_EXCEEDED / Stall",
      severity: "high",
      products: ["agy", "cli", "api"],
      error_codes: ["503", "504", "UNAVAILABLE", "DEADLINE_EXCEEDED"],
      error_patterns: ["503", "504", "DEADLINE_EXCEEDED", "No capacity"],
      root_cause:
        "Upstream model capacity saturation (503) or oversized uncompacted prompt context exceeding backend deadline (504).",
      steps: [
        "Check ModelCraft live upstream status to confirm whether a global 503 wave is active.",
        "If upstream is healthy and you hit 504: add a `.geminiignore` file, run `/compact`, and split the task.",
        "Temporarily switch from flagship Neon to Hydrogen or Flash until capacity recovers.",
      ],
      commands: [
        { label: "Check context hygiene & .geminiignore", os: "all", command: "npx agycraft-mcp doctor" },
      ],
      verify_command: "curl -sI https://modelcraft.dev/data/v1/status.json | head -n 1",
      dont_dos: [
        "Do NOT keep retrying massive 500k+ token prompts on 504 without compacting context first.",
      ],
      deep_link: "https://modelcraft.dev/fix/capacity/503-504-stall",
    },
  },
  {
    id: "mcp-disconnected",
    domain: "mcp",
    regex:
      /MCP.*Disconnected|MCP\s*(?:error\s*)?-32000|-32000\s*:\s*Connection\s+closed|MCP.*Connection\s+closed|EADDRINUSE|httpUrl|streamable.*http|gemini\s+trust|transport.*closed|ENOENT.*npx/i,
    fallback: {
      id: "mcp-disconnected",
      slug: "mcp-disconnected",
      provider: "antigravity",
      route_provider: "agy",
      domain: "mcp",
      title: "MCP Disconnected / Transport Mismatch / Env Stripped",
      severity: "high",
      products: ["agy", "cli"],
      error_codes: ["EADDRINUSE", "MCP_DISCONNECTED"],
      error_patterns: ["MCP Disconnected", "EADDRINUSE", "httpUrl"],
      root_cause:
        "Untrusted workspace directory, `url` (SSE) vs `httpUrl` (Streamable HTTP) key mismatch, port conflict (EADDRINUSE), or `*TOKEN*`/`*KEY*`/`*SECRET*` env vars stripped from MCP child process.",
      steps: [
        "Trust the workspace directory with `gemini trust`.",
        "Run `npx agycraft-mcp doctor` to check JSON syntax, `url` vs `httpUrl`, and env key stripping.",
        "Pass required credentials explicitly inside the server's `env` block in mcp_config.json / settings.json.",
      ],
      commands: [
        { label: "Trust workspace", os: "all", command: "gemini trust" },
        { label: "Run offline config doctor", os: "all", command: "npx agycraft-mcp doctor" },
        { label: "List active MCP servers", os: "all", command: "gemini mcp list" },
      ],
      verify_command: "gemini mcp list",
      dont_dos: [
        "Do NOT log debug text to stdout in stdio MCP servers — stdout is reserved for JSON-RPC frames.",
        "Do NOT set both `url` and `httpUrl` on the same MCP server entry.",
      ],
      deep_link: "https://modelcraft.dev/fix/mcp/mcp-disconnected",
    },
  },
  {
    id: "ssl-proxy",
    domain: "network",
    regex:
      /UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|ECONNRESET|ETIMEDOUT|ECONNREFUSED/i,
    fallback: {
      id: "ssl-proxy",
      slug: "ssl-proxy",
      provider: "google",
      route_provider: "google",
      domain: "network",
      title: "Corporate Proxy / SSL Certificate Verification Failure",
      severity: "medium",
      products: ["agy", "cli", "api"],
      error_codes: ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "SELF_SIGNED_CERT_IN_CHAIN"],
      error_patterns: ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "SELF_SIGNED_CERT_IN_CHAIN"],
      root_cause:
        "Node.js does not automatically trust corporate TLS-inspecting proxy root certificates unless NODE_EXTRA_CA_CERTS is configured.",
      steps: [
        "Export your corporate root CA bundle in PEM format.",
        "Set `NODE_EXTRA_CA_CERTS` in your shell profile and verify the file is readable.",
        "Verify `HTTP_PROXY` / `HTTPS_PROXY` URLs are reachable.",
      ],
      commands: [
        { label: "Configure Node extra CA bundle", os: "unix", command: "export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem" },
        { label: "Verify SSL & proxy setup", os: "all", command: "npx agycraft-mcp doctor" },
      ],
      verify_command: "node -e \"fetch('https://modelcraft.dev/data/v1/status.json').then(r => console.log(r.status))\"",
      dont_dos: [
        "Do NOT permanently set `NODE_TLS_REJECT_UNAUTHORIZED=0` — it disables all TLS verification.",
      ],
      deep_link: "https://modelcraft.dev/fix/network/ssl-proxy",
    },
  },
  {
    id: "function-calling-state",
    domain: "protocol",
    regex:
      /thought_signature|function[\s_]+call|function[\s_]+response|FunctionCall|MALFORMED_FUNCTION_CALL|INVALID_ARGUMENT.*turn|tool_call_id/i,
    fallback: {
      id: "function-calling-state",
      slug: "function-calling-state",
      provider: "google",
      route_provider: "google",
      domain: "protocol",
      title: "Function Calling Turn Alignment / Missing thought_signature",
      severity: "medium",
      products: ["api", "cli", "agy"],
      error_codes: ["INVALID_ARGUMENT"],
      error_patterns: ["thought_signature", "function_call", "function_response"],
      root_cause:
        "Tool call/response turn sequence is misaligned, or Thinking-model `thought_signature` was stripped when replaying assistant tool calls.",
      steps: [
        "Preserve the exact `thought_signature` field on model `functionCall` parts when sending back `functionResponse` turns.",
        "Ensure every `functionCall` turn is immediately followed by matching `functionResponse` parts in the next user/tool turn.",
        "Upgrade `@google/genai` or `@google/gemini-cli` to the latest release.",
      ],
      commands: [
        { label: "Check latest Gemini CLI version", os: "all", command: "npm view @google/gemini-cli version" },
      ],
      verify_command: "Replay a single 2-turn tool call with unmodified model parts including thought_signature.",
      dont_dos: [
        "Do NOT manually reconstruct or strip unknown fields from model `parts` during multi-turn tool calling.",
      ],
      deep_link: "https://modelcraft.dev/fix/protocol/function-calling-state",
    },
  },
  {
    id: "structured-output-schema",
    domain: "protocol",
    regex:
      /(?:response_schema|responseJsonSchema|nesting\s*depth|too\s*many\s*states|additionalProperties|constrained\s*decoding|INVALID_ARGUMENT.*(?:response_?schema|json\s*schema|nesting|states|\$ref))/i,
    fallback: {
      id: "structured-output-schema",
      slug: "structured-output-schema",
      provider: "google",
      route_provider: "google",
      domain: "protocol",
      title: "Structured Output JSON Schema Too Deep or Unsupported Keyword",
      severity: "medium",
      products: ["api", "cli"],
      error_codes: ["INVALID_ARGUMENT"],
      error_patterns: ["response_schema", "nesting depth", "too many states"],
      root_cause:
        "Gemini constrained decoding rejects deeply nested schemas, recursive `$ref` cycles, or excessive union branches ('too many states').",
      steps: [
        "Flatten nested objects to <= 4 levels and remove recursive `$ref` definitions.",
        "Replace large `oneOf`/`anyOf` unions with a flat discriminator string enum + optional fields.",
        "Keep property descriptions concise so grammar compilation stays within state limits.",
      ],
      commands: [
        { label: "Run doctor preflight", os: "all", command: "npx agycraft-mcp doctor" },
      ],
      verify_command: "Re-run the API call with flattened JSON schema (depth <= 4, no recursive $ref).",
      dont_dos: [
        "Do NOT pass unconstrained TypeScript ASTs or OpenAPI specs directly as `response_schema`.",
      ],
      deep_link: "https://modelcraft.dev/fix/protocol/structured-output-schema",
    },
  },
];

function extractSignals(errorText: string): {
  http_status: string | null;
  retry_delay: string | null;
  quota_metric: string | null;
} {
  const httpMatch = errorText.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
  const retryMatch = errorText.match(/retryDelay["']?\s*[:=]\s*["']?([0-9.]+s?)/i);
  const metricMatch = errorText.match(/quotaMetric["']?\s*[:=]\s*["']?([a-zA-Z0-9._/-]+)/i);

  return {
    http_status: httpMatch?.[1] ?? null,
    retry_delay: retryMatch?.[1] ?? null,
    quota_metric: metricMatch?.[1] ?? null,
  };
}

export function diagnoseError(options: {
  errorText: string;
  product?: string;
  localRecords?: UsageRecord[];
  statusSnapshot?: StatusSnapshot | null;
  diagnosisEntries?: DiagnosisEntry[];
  authMode?: AuthMode | "auto";
  authContext?: AuthContext;
  cliChannel?: string;
  channels?: ChannelsSnapshot | ChannelRegistry;
  nowMs?: number;
  locale?: SupportedLocale;
}): DiagnosisResult {
  const locale = options.locale ?? "en";
  const text = options.errorText;
  const lowerText = text.toLowerCase();
  const signals = extractSignals(text);
  const nowMs = options.nowMs ?? Date.now();
  const registry =
    options.channels instanceof ChannelRegistry
      ? options.channels
      : options.channels
        ? ChannelRegistry.fromSnapshot(options.channels)
        : loadBundledChannelRegistry();

  const { resolvedChannel, analysis: authChannelAnalysis } = resolveErrorAuthChannel({
    errorText: text,
    authMode: options.authMode,
    authContext: options.authContext,
    cliChannel: options.cliChannel,
    registry,
  });

  const upstreamStatus = options.statusSnapshot?.overall_status ?? "unknown";
  const hasActiveIncident =
    upstreamStatus === "degraded" ||
    upstreamStatus === "outage" ||
    (options.statusSnapshot?.active_incidents?.some(
      (i) => i.status !== "resolved",
    ) ??
      false);

  const skip403AuthMismatch = isExternalGcpDataPlane403(text);

  // Match against built-in regex rules first for precision, then enrich from remote diagnosis entries
  let matchedRule: PatternRule | null = null;
  for (const rule of BUILTIN_RULES) {
    if (skip403AuthMismatch && rule.id === "403-auth-mismatch") {
      continue;
    }
    if (rule.regex.test(text)) {
      matchedRule = rule;
      break;
    }
  }

  const GENERIC_ERROR_CODES = new Set([
    "400",
    "401",
    "403",
    "404",
    "500",
    "502",
    "503",
    "504",
    "invalid_argument",
  ]);

  const skipGeneric403 =
    skip403AuthMismatch ||
    (matchedRule !== null && SPECIFIC_GCP_RULE_IDS.has(matchedRule.id));

  let remoteMatch: DiagnosisEntry | null = null;
  let bestScore = 0;
  for (const entry of options.diagnosisEntries ?? []) {
    if (
      skipGeneric403 &&
      (entry.id === "google-403-auth-mismatch" || entry.slug === "403-auth-mismatch")
    ) {
      continue;
    }
    if (!isEntryApplicableToChannel(entry, resolvedChannel, registry)) {
      continue;
    }
    let score = 0;
    let hasSpecificSignal = false;
    const codeSet = new Set((entry.error_codes ?? []).map((c) => c.toLowerCase()));
    for (const p of entry.error_patterns ?? []) {
      const lp = p.toLowerCase();
      if (lowerText.includes(lp)) {
        if (codeSet.has(lp) || GENERIC_ERROR_CODES.has(lp)) {
          score += 2;
        } else {
          score += 10;
          hasSpecificSignal = true;
        }
      }
    }
    for (const c of entry.error_codes ?? []) {
      const lc = c.toLowerCase();
      if (lowerText.includes(lc)) {
        score += 2;
        if (!GENERIC_ERROR_CODES.has(lc)) {
          hasSpecificSignal = true;
        }
      }
    }
    if (matchedRule && (entry.id === matchedRule.id || entry.slug === matchedRule.id)) {
      score += 25;
      hasSpecificSignal = true;
    }
    if (
      resolvedChannel !== "unknown" &&
      resolvedChannel !== "mixed_ambiguous" &&
      entry.applicable_auth_modes?.some((m) => registry.matchesChannel(m, resolvedChannel))
    ) {
      score += 20;
    }
    if (findChannelVariant(entry, resolvedChannel, registry)) {
      score += 15;
    }
    if (hasSpecificSignal && score > bestScore) {
      bestScore = score;
      remoteMatch = entry;
    }
  }

  const rawChosen = remoteMatch ?? matchedRule?.fallback ?? null;
  const chosen = rawChosen
    ? applyChannelPrescription({
        chosen: rawChosen,
        resolvedChannel,
        registry,
        locale,
      })
    : null;

  if (!chosen) {
    return {
      matched: false,
      domain: "unknown",
      diagnosis_id: "unclassified",
      title: "Unclassified Error",
      confidence: "low",
      attribution: hasActiveIncident
        ? `Upstream status is currently "${upstreamStatus}" — this may be related to an active provider incident.`
        : "No known fault signature matched. Run `npx agycraft-mcp doctor` to check local environment hygiene.",
      root_cause:
        "Error text did not match the 5 primary fault domains (quota, auth, capacity, mcp, network) or protocol signatures.",
      steps: [
        "Run `npx agycraft-mcp doctor` to inspect local config syntax, auth env booleans, and proxy settings.",
        "Check https://modelcraft.dev/fix for the latest community-verified troubleshooting guides.",
      ],
      commands: [
        { label: "Run local preflight doctor", os: "all", command: "npx agycraft-mcp doctor" },
      ],
      verify_command: "npx agycraft-mcp doctor",
      dont_dos: [
        "Do NOT paste raw API keys, OAuth tokens, or private code when asking for help.",
      ],
      deep_link: "https://modelcraft.dev/fix",
      official_source_url: "https://aistudio.google.com/docs/troubleshooting",
      upstream_status: upstreamStatus,
      extracted_signals: signals,
      auth_channel_analysis: authChannelAnalysis,
    };
  }

  // Cross-correlate local 5h usage (strictly isolated by resolvedChannel) & upstream status for attribution
  const resolvedChannelDef =
    resolvedChannel !== "unknown" && resolvedChannel !== "mixed_ambiguous"
      ? registry.getChannel(resolvedChannel)
      : undefined;
  const windowType = resolvedChannelDef?.definition.quota_reset_policy.window_type;
  const isRollingBucketChannel = !windowType || windowType === "rolling_5h_7d";

  let attribution = `Matched fault domain: ${chosen.domain}.`;
  if (chosen.domain === "quota") {
    const fiveHoursAgo = nowMs - 5 * 3600 * 1000;
    const recentRecords = (options.localRecords ?? []).filter((r) => {
      if (Date.parse(r.ts) < fiveHoursAgo) {
        return false;
      }
      if (resolvedChannel !== "unknown" && resolvedChannel !== "mixed_ambiguous" && r.auth_mode) {
        return registry.matchesChannel(r.auth_mode, resolvedChannel);
      }
      return true;
    });
    const recentTokens = recentRecords.reduce(
      (sum, r) => sum + r.input_tokens + r.output_tokens,
      0,
    );

    if (!isRollingBucketChannel && resolvedChannelDef) {
      const displayName =
        locale === "zh" && resolvedChannelDef.definition.display_name_zh
          ? resolvedChannelDef.definition.display_name_zh
          : resolvedChannelDef.definition.display_name;
      const throttlingGuidance =
        getLocalizedBehavior(
          resolvedChannelDef.definition.recommended_behaviors,
          "throttling_guidance",
          locale,
        ) ?? resolvedChannelDef.definition.recommended_behaviors.throttling_guidance;
      attribution = hasActiveIncident
        ? `POSSIBLE UPSTREAM INCIDENT (${upstreamStatus}) on ${displayName}: ${throttlingGuidance}`
        : `${displayName} (${resolvedChannelDef.definition.billing_model}, ${recentRecords.length} recent channel turns / ${recentTokens.toLocaleString()} tokens): ${throttlingGuidance}`;
    } else if (lowerText.includes("limit: 0") || (recentRecords.length > 0 && recentTokens < 50_000)) {
      attribution =
        "LIKELY FALSE EXHAUSTION / ENTITLEMENT DESYNC: Local 5h usage is very low (<50k tokens) or `limit: 0` was returned. Check billing/account sync or Reset Onboarding before waiting.";
    } else if (recentTokens >= 500_000) {
      attribution = `REAL QUOTA CAP: Local 5h usage is high (${recentTokens.toLocaleString()} tokens across ${recentRecords.length} turns). Switch to a lighter model (Hydrogen/Flash) and wait for rolling 5h relief.`;
    } else if (hasActiveIncident) {
      attribution = `POSSIBLE UPSTREAM INCIDENT: Upstream status is "${upstreamStatus}" — 429s may be caused by upstream throttling.`;
    } else {
      attribution =
        "QUOTA / RATE LIMIT HIT: Enable local numeric usage logging (`npx agycraft-mcp setup`) to distinguish real 5h/7d exhaustion from entitlement desync.";
    }
  } else if (chosen.domain === "capacity") {
    attribution = hasActiveIncident
      ? `UPSTREAM OUTAGE/DEGRADATION CONFIRMED (${upstreamStatus}): Not a local machine issue. Wait for recovery or temporarily switch to Flash/Hydrogen.`
      : "LOCAL CONTEXT OR TRANSIENT CAPACITY SPIKE: Upstream status appears operational; check for oversized context (>200k tokens) and add `.geminiignore`.";
  }

  return localizeDiagnosisEntry(
    {
      matched: true,
      domain: chosen.domain,
      diagnosis_id: chosen.id,
      title: chosen.title,
      confidence: "high",
      attribution,
      root_cause: chosen.root_cause,
      steps: chosen.steps,
      commands: chosen.commands,
      verify_command: chosen.verify_command,
      dont_dos: chosen.dont_dos,
      deep_link: chosen.deep_link.startsWith("/")
        ? `https://modelcraft.dev${chosen.deep_link}`
        : chosen.deep_link,
      official_source_url: chosen.official_source_url ?? null,
      upstream_status: upstreamStatus,
      extracted_signals: signals,
      auth_channel_analysis: authChannelAnalysis,
    },
    locale,
  );
}
