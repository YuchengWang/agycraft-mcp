export type SnapshotName =
  | "models"
  | "chronicle"
  | "diagnosis"
  | "quotas"
  | "status"
  | "updates"
  | "channels";

export interface ModelSpecs {
  context_window_tokens: number;
  max_output_tokens: number;
  supports_thinking: boolean;
  thinking_levels: string[];
  implicit_cache_min_tokens: number;
  speed_tier: string;
  reasoning_tier: string;
  modalities_in: string[];
  modalities_out: string[];
}

export interface ModelPricing {
  input_per_1m_usd: number;
  output_per_1m_usd: number;
  cached_input_per_1m_usd?: number | null;
  thinking_billed_as_output: boolean;
  currency?: string;
  notes?: string;
}

export interface ModelQuotaProfile {
  shared_bucket_cost_tier: "low" | "medium" | "high" | "very_high" | string;
  relative_weight?: number;
  bucket_name?: string;
  notes?: string;
}

export interface ModelEntry {
  id: string;
  provider: "google" | "antigravity" | "anthropic" | string;
  api_model_id: string;
  aliases?: string[];
  display_name: string;
  family: string;
  codename?: string | null;
  lifecycle: "active" | "preview" | "deprecated" | "removed" | string;
  deprecated_date?: string | null;
  replacement_model_id?: string | null;
  featured?: boolean;
  summary: string;
  specs: ModelSpecs;
  pricing: ModelPricing;
  quota_profile: ModelQuotaProfile;
  availability?: {
    products: string[];
    plans: string[];
  };
  task_fit?: Record<string, string | number>;
  best_for: string[];
  not_recommended_for: string[];
  orchestrator_pairings?: Array<Record<string, unknown>>;
  history?: Array<Record<string, unknown>>;
  official_source_urls: string[];
  verified_at?: string;
}

export interface SuffixStripPatternRule {
  pattern: string;
  capture_thinking_tier_group?: number;
}

export interface VersionFormatRule {
  pattern: string;
  replace: string;
}

export interface FallbackPricingRule {
  match_any: string[];
  input_per_1m_usd: number;
  cached_ratio?: number;
  cached_input_per_1m_usd?: number;
  output_per_1m_usd: number;
  tier: string;
}

export interface FallbackPricingConfig {
  default: {
    input_per_1m_usd: number;
    cached_ratio?: number;
    cached_input_per_1m_usd?: number;
    output_per_1m_usd: number;
    tier: string;
  };
  rules: FallbackPricingRule[];
}

export interface NormalizationRules {
  rules_version?: number;
  placeholder_prefixes?: string[];
  enum_mappings?: Record<string, string>;
  prefix_strip_patterns?: string[];
  suffix_strip_patterns?: SuffixStripPatternRule[];
  version_format_rules?: VersionFormatRule[];
  fallback_pricing?: FallbackPricingConfig;
}

export interface ModelsSnapshot {
  schema_version: string;
  catalog_revision?: number;
  generated_at: string;
  providers: Array<string | { id: string; name?: string; docs_url?: string }>;
  models: ModelEntry[];
  normalization_rules?: NormalizationRules;
  orchestrator_recipes: Array<Record<string, unknown>>;
}

export interface ChronicleEntry {
  id: string;
  date: string;
  provider: string;
  product?: string;
  entity_ids: string[];
  change_type: "added" | "changed" | "removed" | "deprecated" | "fixed" | string;
  scope: "model" | "feature" | "quota" | "limit" | "diagnosis" | "reset" | string;
  title: string;
  before: string;
  after: string;
  impact: string;
  official_source_url: string;
  trust_level: string;
}

export interface ChronicleSnapshot {
  schema_version: string;
  generated_at: string;
  entries: ChronicleEntry[];
}

export interface DiagnosisCommand {
  label: string;
  os: string;
  command: string;
}

export interface ChannelPrescriptionOverride {
  title?: string;
  root_cause?: string;
  steps?: string[];
  commands?: DiagnosisCommand[];
  verify_command?: string;
  dont_dos?: string[];
  deep_link?: string;
}

export interface DiagnosisEntry {
  id: string;
  slug: string;
  provider: "google" | "antigravity" | string;
  route_provider?: "google" | "agy" | string;
  domain: "quota" | "auth" | "capacity" | "mcp" | "network" | "protocol" | string;
  title: string;
  severity: string;
  products: string[];
  error_codes: string[];
  error_patterns: string[];
  symptoms?: string[];
  root_cause: string;
  steps: string[];
  commands: DiagnosisCommand[];
  verify_command: string;
  dont_dos: string[];
  applicable_auth_modes?: string[];
  channel_variants?: Record<string, ChannelPrescriptionOverride>;
  verified_at?: string;
  verified_version?: string;
  resolved_in_version?: string | null;
  deep_link: string;
  official_source_url?: string;
  history?: Array<Record<string, unknown>>;
}

export interface DiagnosisSnapshot {
  schema_version: string;
  generated_at: string;
  domains: string[];
  entries: DiagnosisEntry[];
}

export interface QuotaPlanEntry {
  id: string;
  name: string;
  provider?: string;
  product?: string;
  window_5h?: string;
  window_7d?: string;
  pt_midnight_reset?: boolean;
  shared_bucket?: boolean;
  ai_credits?: string;
  notes?: string;
  [key: string]: unknown;
}

export interface QuotasSnapshot {
  schema_version: string;
  generated_at: string;
  reset_rules: {
    pt_midnight_timezone: string;
    rolling_window_hours: number;
    weekly_cap_days: number;
    implicit_cache_min_tokens: number;
    notes?: string;
  };
  reset_rules_notes_zh?: string;
  plans: QuotaPlanEntry[];
  saving_tips: string[];
  official_source_urls: string[];
}

export interface StatusSurface {
  id: string;
  provider: string;
  name: string;
  status: string;
  summary: string;
  source_url: string;
  trust_level: string;
  updated_at: string;
}

export interface StatusIncident {
  id?: string;
  title: string;
  status: string;
  severity?: string;
  updated_at?: string;
  url?: string;
}

export interface StatusSnapshot {
  schema_version: string;
  generated_at: string;
  overall_status: "operational" | "degraded" | "outage" | "unknown" | string;
  surfaces: StatusSurface[];
  active_incidents: StatusIncident[];
  latest_versions: {
    gemini_cli?: string | Record<string, unknown> | null;
    google_genai_pypi?: string | Record<string, unknown> | null;
    agy_cli_script?: string | Record<string, unknown> | null;
    agycraft_mcp?: string | Record<string, unknown> | null;
  };
  sources_checked: Array<string | Record<string, unknown>>;
}

export interface UpdateItem {
  id: string;
  provider: string;
  product: string;
  category: string;
  severity: string;
  trust_level: string;
  title: string;
  summary: string;
  url: string;
  published_at: string;
  source: string;
}

export interface UpdatesSnapshot {
  schema_version: string;
  generated_at: string;
  total_count: number;
  items: UpdateItem[];
}

export interface ChannelDetectionConfig {
  endpoint_regexes: string[];
  log_auth_method_values: string[];
  settings_auth_type_patterns?: string[];
  env_presence_keys: string[];
  env_true_only_keys?: string[];
  env_conflict_keys: string[];
  local_config_files: string[];
  agy_settings_keys?: string[];
}

export interface ChannelQuotaResetPolicy {
  window_type: "rolling_5h_7d" | "rpm_tpm_regional" | "rpm_tpm_rpd_tiered" | string;
  reset_timezone: string;
  reset_clock: string | null;
  supports_kv_cache_discount: boolean;
  kv_cache_discount_rate?: string;
  background_call_billed: boolean;
  thinking_bucket_multiplier?: string | null;
}

export interface ChannelRecommendedBehaviors {
  thinking_guidance: string;
  thinking_guidance_zh?: string;
  kv_cache_guidance: string;
  kv_cache_guidance_zh?: string;
  throttling_guidance: string;
  throttling_guidance_zh?: string;
  background_spend_guidance?: string;
  background_spend_guidance_zh?: string;
  model_routing_guidance?: string;
  model_routing_guidance_zh?: string;
  isolation_commands: string[];
  verify_command: string;
}

export interface AuthChannelDefinition {
  channel_id: string;
  legacy_id?: string;
  aliases?: string[];
  display_name: string;
  display_name_zh?: string;
  category: "subscription" | "cloud_payg" | "developer_api" | string;
  billing_model: string;
  priority: number;
  detection: ChannelDetectionConfig;
  error_signature_regexes: string[];
  quota_reset_policy: ChannelQuotaResetPolicy;
  recommended_behaviors: ChannelRecommendedBehaviors;
}

export interface ChannelsSnapshot {
  schema_version: string;
  generated_at?: string;
  updated_at?: string;
  channels?: AuthChannelDefinition[];
  auth_channels?: AuthChannelDefinition[];
}

export interface SnapshotMap {
  models: ModelsSnapshot;
  chronicle: ChronicleSnapshot;
  diagnosis: DiagnosisSnapshot;
  quotas: QuotasSnapshot;
  status: StatusSnapshot;
  updates: UpdatesSnapshot;
  channels: ChannelsSnapshot;
}

export type KnownAuthMode =
  | "google_oauth"
  | "gcp_vertex_adc"
  | "gcp_adc"
  | "gemini_api_key"
  | "api_key"
  | "vertex_express_key"
  | "unknown";

export type AuthMode = KnownAuthMode | (string & {});

export interface AuthContext {
  active_auth_mode: AuthMode;
  detected_modes: AuthMode[];
  has_mixed_auth: boolean;
  isolation_note: string;
  active_channel_id?: string;
  detected_channels?: string[];
  env_conflicts?: Record<string, string[]>;
}

export type SessionKind =
  | "parent"
  | "user_subagent"
  | "agy_monitor"
  | "agy_checkpoint";

export type RequestedModelTier =
  | "inherit"
  | "omitted"
  | "flash"
  | "flash_lite"
  | "pro"
  | "unknown";
