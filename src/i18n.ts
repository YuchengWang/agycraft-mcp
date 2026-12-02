import type { ChannelRecommendedBehaviors } from "./types.js";

export type SupportedLocale = "en" | "zh";
export type LangOption = "en" | "zh" | "auto";

function normalizeExplicitLang(raw: string | undefined): SupportedLocale | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "auto") {
    return undefined;
  }
  if (normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh";
  }
  if (normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_")) {
    return "en";
  }
  return undefined;
}

/**
 * Resolve effective output locale.
 * Priority: explicit `lang` param > `AGYCRAFT_LANG` env > system `LC_ALL`/`LC_MESSAGES`/`LANG` > `"en"`.
 */
export function resolveLocale(
  explicitLang?: string,
  env: NodeJS.ProcessEnv = process.env,
): SupportedLocale {
  const fromArg = normalizeExplicitLang(explicitLang);
  if (fromArg) {
    return fromArg;
  }

  const fromEnv = normalizeExplicitLang(env.AGYCRAFT_LANG);
  if (fromEnv) {
    return fromEnv;
  }

  const sysLocale = (env.LC_ALL || env.LC_MESSAGES || env.LANG || "").trim().toLowerCase();
  if (sysLocale.includes("zh")) {
    return "zh";
  }

  return "en";
}

function hasNonEmptyValue(val: unknown): boolean {
  if (typeof val === "string") {
    return val.trim().length > 0;
  }
  if (Array.isArray(val)) {
    return val.length > 0;
  }
  return val !== undefined && val !== null;
}

/**
 * Recursively localize snapshot/record objects:
 * - `"en"`: keeps primary English fields and strips all `*_zh` keys to reduce token overhead.
 * - `"zh"`: promotes non-empty `*_zh` keys onto their primary counterparts (falling back to primary) and strips `*_zh`.
 */
export function localizeSnapshotText<T>(value: T, locale: SupportedLocale): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => localizeSnapshotText(item, locale)) as unknown as T;
  }

  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(record)) {
    if (key.endsWith("_zh")) {
      continue;
    }
    out[key] = localizeSnapshotText(val, locale);
  }

  if (locale === "zh") {
    for (const [key, val] of Object.entries(record)) {
      if (!key.endsWith("_zh") || !hasNonEmptyValue(val)) {
        continue;
      }
      if (key === "reset_rules_notes_zh" && out.reset_rules && typeof out.reset_rules === "object") {
        (out.reset_rules as Record<string, unknown>).notes = val;
        continue;
      }
      const baseKey = key.slice(0, -3);
      if (baseKey === "fix_steps" && !("fix_steps" in out) && "steps" in out) {
        out.steps = localizeSnapshotText(val, locale);
      } else {
        out[baseKey] = localizeSnapshotText(val, locale);
      }
    }
  }

  return out as T;
}

export function localizeDiagnosisEntry<T>(entry: T, locale: SupportedLocale): T {
  return localizeSnapshotText(entry, locale);
}

export function localizeModelEntry<T>(entry: T, locale: SupportedLocale): T {
  return localizeSnapshotText(entry, locale);
}

export type LocalizedBehaviorKey =
  | "thinking_guidance"
  | "kv_cache_guidance"
  | "throttling_guidance"
  | "background_spend_guidance"
  | "model_routing_guidance";

export function getLocalizedBehavior(
  behaviors: ChannelRecommendedBehaviors | undefined,
  key: LocalizedBehaviorKey,
  locale: SupportedLocale,
): string | undefined {
  if (!behaviors) {
    return undefined;
  }
  if (locale === "zh") {
    const zhKey = `${key}_zh` as keyof ChannelRecommendedBehaviors;
    const zhVal = behaviors[zhKey];
    if (typeof zhVal === "string" && zhVal.trim().length > 0) {
      return zhVal;
    }
  }
  const enVal = behaviors[key];
  return typeof enVal === "string" ? enVal : undefined;
}
