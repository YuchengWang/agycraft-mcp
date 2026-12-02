import type {
  ChannelRegistry,
  CompiledAuthChannel,
} from "../collectors/channel-registry.js";
import type {
  AuthContext,
  AuthMode,
  ChannelPrescriptionOverride,
  DiagnosisCommand,
  DiagnosisEntry,
} from "../types.js";

export interface AuthChannelAnalysis {
  resolved_channel: string;
  resolution_source:
    | "error_signature"
    | "explicit_auth_mode"
    | "cli_log"
    | "auth_context"
    | "mixed_ambiguous"
    | "unknown";
  cross_talk_detected: boolean;
  expected_channel?: string;
  isolation_commands?: string[];
  note: string;
}

export interface ChannelResolutionOutput {
  resolvedChannel: string;
  analysis: AuthChannelAnalysis;
}

function normalizeCandidateChannel(
  raw: string | undefined | null,
  registry: ChannelRegistry,
): string | undefined {
  if (!raw || typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "auto" || trimmed === "unknown") {
    return undefined;
  }
  return registry.resolveChannelId(trimmed);
}

export function resolveErrorAuthChannel(params: {
  errorText: string;
  authMode?: AuthMode | "auto";
  authContext?: AuthContext;
  cliChannel?: string;
  registry: ChannelRegistry;
}): ChannelResolutionOutput {
  const { errorText, authMode, authContext, cliChannel, registry } = params;

  const explicitChannel = normalizeCandidateChannel(authMode, registry);
  const logChannel = normalizeCandidateChannel(cliChannel, registry);
  const staticChannel = normalizeCandidateChannel(
    authContext?.active_channel_id ?? authContext?.active_auth_mode,
    registry,
  );
  const expectedChannel = explicitChannel ?? logChannel ?? staticChannel;

  // Level 1: Error text strong signature match
  const signatureMatch = registry.matchErrorText(errorText);
  if (signatureMatch) {
    const resolved = signatureMatch.channelId;
    const crossTalk = Boolean(
      expectedChannel && !registry.matchesChannel(expectedChannel, resolved),
    );
    const isolationCommands =
      signatureMatch.definition.recommended_behaviors.isolation_commands;
    return {
      resolvedChannel: resolved,
      analysis: {
        resolved_channel: resolved,
        resolution_source: "error_signature",
        cross_talk_detected: crossTalk,
        ...(expectedChannel ? { expected_channel: expectedChannel } : {}),
        ...(crossTalk || authContext?.has_mixed_auth
          ? { isolation_commands: isolationCommands }
          : {}),
        note: crossTalk
          ? `Cross-talk detected: expected/active channel "${expectedChannel}", but error signature matched "${resolved}" (${signatureMatch.definition.display_name}). Isolate env vars before retrying.`
          : `Error signature matched auth channel "${resolved}" (${signatureMatch.definition.display_name}).`,
      },
    };
  }

  // Level 2: Explicit auth_mode != "auto"
  if (explicitChannel) {
    const ch = registry.getChannel(explicitChannel);
    const mixedWithStatic = Boolean(
      authContext?.has_mixed_auth ||
        (staticChannel && !registry.matchesChannel(explicitChannel, staticChannel)),
    );
    return {
      resolvedChannel: explicitChannel,
      analysis: {
        resolved_channel: explicitChannel,
        resolution_source: "explicit_auth_mode",
        cross_talk_detected: false,
        ...(mixedWithStatic && ch
          ? { isolation_commands: ch.definition.recommended_behaviors.isolation_commands }
          : {}),
        note: ch
          ? `Using explicit auth_mode "${explicitChannel}" (${ch.definition.display_name}).`
          : `Using explicit auth_mode "${explicitChannel}".`,
      },
    };
  }

  // Level 3: Recent active cli-*.log channel
  if (logChannel) {
    const ch = registry.getChannel(logChannel);
    return {
      resolvedChannel: logChannel,
      analysis: {
        resolved_channel: logChannel,
        resolution_source: "cli_log",
        cross_talk_detected: false,
        ...(authContext?.has_mixed_auth && ch
          ? { isolation_commands: ch.definition.recommended_behaviors.isolation_commands }
          : {}),
        note: ch
          ? `Resolved active channel "${logChannel}" (${ch.definition.display_name}) from recent cli-*.log.`
          : `Resolved active channel "${logChannel}" from recent cli-*.log.`,
      },
    };
  }

  // Level 4: Static authContext
  if (authContext?.has_mixed_auth) {
    const fallback = staticChannel ?? "mixed_ambiguous";
    const ch = staticChannel ? registry.getChannel(staticChannel) : undefined;
    const detectedList = authContext.detected_channels ?? authContext.detected_modes;
    return {
      resolvedChannel: fallback,
      analysis: {
        resolved_channel: fallback,
        resolution_source: "mixed_ambiguous",
        cross_talk_detected: false,
        ...(ch
          ? { isolation_commands: ch.definition.recommended_behaviors.isolation_commands }
          : {}),
        note: `Mixed auth contexts detected (${detectedList.join(", ")}) with no channel-specific error signature or cli-*.log event. Verify active auth channel to avoid cross-channel misattribution.`,
      },
    };
  }

  if (staticChannel) {
    const ch = registry.getChannel(staticChannel);
    return {
      resolvedChannel: staticChannel,
      analysis: {
        resolved_channel: staticChannel,
        resolution_source: "auth_context",
        cross_talk_detected: false,
        note: ch
          ? `Resolved single local auth channel "${staticChannel}" (${ch.definition.display_name}).`
          : `Resolved local auth channel "${staticChannel}".`,
      },
    };
  }

  return {
    resolvedChannel: "unknown",
    analysis: {
      resolved_channel: "unknown",
      resolution_source: "unknown",
      cross_talk_detected: false,
      note: "No specific auth channel resolved; using channel-agnostic diagnostics.",
    },
  };
}

export function findChannelVariant(
  entry: DiagnosisEntry,
  resolvedChannel: string,
  registry: ChannelRegistry,
): ChannelPrescriptionOverride | undefined {
  if (!entry.channel_variants || resolvedChannel === "unknown") {
    return undefined;
  }
  if (entry.channel_variants[resolvedChannel]) {
    return entry.channel_variants[resolvedChannel];
  }
  const compiled = registry.getChannel(resolvedChannel);
  if (compiled) {
    if (compiled.legacyId && entry.channel_variants[compiled.legacyId]) {
      return entry.channel_variants[compiled.legacyId];
    }
    for (const alias of compiled.aliases) {
      if (entry.channel_variants[alias]) {
        return entry.channel_variants[alias];
      }
    }
  }
  return undefined;
}

export function isEntryApplicableToChannel(
  entry: DiagnosisEntry,
  resolvedChannel: string,
  registry: ChannelRegistry,
): boolean {
  if (
    !entry.applicable_auth_modes ||
    entry.applicable_auth_modes.length === 0 ||
    resolvedChannel === "unknown" ||
    resolvedChannel === "mixed_ambiguous"
  ) {
    return true;
  }
  return entry.applicable_auth_modes.some((m) =>
    registry.matchesChannel(m, resolvedChannel),
  );
}

const GENERIC_CHANNEL_SENSITIVE_RULE_IDS = new Set([
  "429-desync",
  "google-429-desync",
  "weekly-cap",
  "403-auth-mismatch",
  "google-403-auth-mismatch",
]);

function buildIsolationCommands(channel: CompiledAuthChannel): DiagnosisCommand[] {
  const cmds: DiagnosisCommand[] = channel.definition.recommended_behaviors.isolation_commands.map(
    (cmd, idx) => ({
      label:
        idx === 0
          ? `Isolate ${channel.definition.display_name} env`
          : `Configure ${channel.definition.display_name} env`,
      os: "unix",
      command: cmd,
    }),
  );
  cmds.push({
    label: `Verify ${channel.definition.display_name}`,
    os: "all",
    command: channel.definition.recommended_behaviors.verify_command,
  });
  return cmds;
}

export function applyChannelPrescription(params: {
  chosen: DiagnosisEntry;
  resolvedChannel: string;
  registry: ChannelRegistry;
}): DiagnosisEntry {
  const { chosen, resolvedChannel, registry } = params;
  const variant = findChannelVariant(chosen, resolvedChannel, registry);
  if (variant) {
    return {
      ...chosen,
      title: variant.title ?? chosen.title,
      root_cause: variant.root_cause ?? chosen.root_cause,
      steps: variant.steps ?? chosen.steps,
      commands: variant.commands ?? chosen.commands,
      verify_command: variant.verify_command ?? chosen.verify_command,
      dont_dos: variant.dont_dos ?? chosen.dont_dos,
      deep_link: variant.deep_link ?? chosen.deep_link,
    };
  }

  const channel =
    resolvedChannel !== "unknown" && resolvedChannel !== "mixed_ambiguous"
      ? registry.getChannel(resolvedChannel)
      : undefined;
  if (!channel) {
    return chosen;
  }

  // Only adapt generic cross-channel rules (leave specific GCP rules like gcp-vertex-api-disabled intact)
  const isGenericChannelSensitive =
    GENERIC_CHANNEL_SENSITIVE_RULE_IDS.has(chosen.id) ||
    GENERIC_CHANNEL_SENSITIVE_RULE_IDS.has(chosen.slug);

  if (!isGenericChannelSensitive) {
    return chosen;
  }

  const behaviors = channel.definition.recommended_behaviors;
  const policy = channel.definition.quota_reset_policy;
  const isoCommands = buildIsolationCommands(channel);

  if (chosen.domain === "quota") {
    if (policy.window_type === "rolling_5h_7d") {
      // Consumer OAuth track: strip any cloud-billing / gcloud / AI Studio cross-contamination
      const cleanSteps = chosen.steps.filter(
        (s) => !/gcloud|aiplatform|cloud\s*billing|aistudio\.google\.com/i.test(s),
      );
      return {
        ...chosen,
        root_cause: `Shared ${policy.window_type} quota bucket exhausted or entitlement desync on ${channel.definition.display_name}. ${behaviors.throttling_guidance}`,
        steps:
          cleanSteps.length > 0
            ? cleanSteps
            : [behaviors.throttling_guidance, behaviors.kv_cache_guidance],
        commands: isoCommands,
        verify_command: behaviors.verify_command,
      };
    }

    // Non-rolling-5h channels (Vertex ADC, Gemini API Key, Vertex Express, custom OIDC/WIF, etc.)
    const steps = [
      behaviors.throttling_guidance,
      behaviors.kv_cache_guidance,
      ...(behaviors.background_spend_guidance ? [behaviors.background_spend_guidance] : []),
    ];
    return {
      ...chosen,
      title: `429 Rate Limit / Quota Exhausted (${channel.definition.display_name})`,
      root_cause: `${channel.definition.display_name} (${channel.definition.billing_model}, window: ${policy.window_type}): ${behaviors.throttling_guidance}`,
      steps,
      commands: isoCommands,
      verify_command: behaviors.verify_command,
      dont_dos: [
        "Do NOT apply consumer OAuth shared-bucket onboarding resets to this auth channel.",
        ...chosen.dont_dos.filter(
          (d) => !/reset\s*onboarding|5h\/7d/i.test(d),
        ),
      ],
    };
  }

  if (chosen.domain === "auth") {
    return {
      ...chosen,
      title: `401/403 Auth & Entitlement Mismatch (${channel.definition.display_name})`,
      root_cause: `Authentication or entitlement mismatch on ${channel.definition.display_name}. Ensure conflicting credentials from other channels are unset.`,
      steps: [
        `Isolate environment variables for ${channel.definition.display_name}.`,
        behaviors.throttling_guidance,
        `Verify connectivity with: ${behaviors.verify_command}`,
      ],
      commands: isoCommands,
      verify_command: behaviors.verify_command,
    };
  }

  return chosen;
}
