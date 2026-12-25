import {
  MAX_TOOL_ITERATIONS_DEFAULT,
  MAX_TOOL_ITERATIONS_MAX,
  MAX_TOOL_ITERATIONS_MIN,
} from '@mangostudio/shared/app-settings';
import type {
  PromptCachePreference,
  ProviderRuntimeSettings,
  ProviderSettingsDescriptor,
  ReasoningPolicy,
} from '@mangostudio/shared/provider-settings';
import { clampReasoningEffort, isDeprecatedProvider } from '@mangostudio/shared/provider-settings';
import type { ProviderType, ReasoningEffort } from '@mangostudio/shared/types';

import type { GenerationConfig } from '../types';

interface ProviderSettingsPolicy {
  displayName: string;
  reasoning: ReasoningPolicy;
  promptCachingSupported: boolean;
  /**
   * The cache preferences a request can carry out, empty when the vendor leaves
   * no choice. Gemini is empty although it has an opt-out: the vendor says it
   * has no effect before 2027-01-12.
   */
  promptCachePreferences: ReadonlyArray<PromptCachePreference>;
  promptCacheAlwaysOnForSomeModels?: boolean;
  toolUseSupported: boolean;
  // The next three say what the provider's requests really carry, so the settings page
  // offers no switch that changes nothing. A request builder that starts or stops sending
  // one of these fields changes its flag here.
  reasoningEffortSupported: boolean;
  parallelToolCallsSupported: boolean;
  providerCompactionSupported: boolean;
  structuredOutputSupported: boolean;
  /** Highest limit a user may set, or null when the provider takes none. */
  maxOutputTokensLimit: number | null;
}

const PROVIDER_POLICIES: Record<ProviderType, ProviderSettingsPolicy> = {
  gemini: {
    displayName: 'Gemini',
    reasoning: buildReasoningPolicy(['low', 'medium', 'high'], true, true),
    promptCachingSupported: true,
    promptCachePreferences: [],
    toolUseSupported: true,
    reasoningEffortSupported: true,
    parallelToolCallsSupported: false,
    providerCompactionSupported: false,
    structuredOutputSupported: true,
    maxOutputTokensLimit: 65_536,
  },
  openai: {
    displayName: 'OpenAI',
    reasoning: buildReasoningPolicy(['low', 'medium', 'high', 'xhigh'], true, true),
    promptCachingSupported: true,
    promptCachePreferences: ['auto', 'off'],
    promptCacheAlwaysOnForSomeModels: true,
    toolUseSupported: true,
    reasoningEffortSupported: true,
    parallelToolCallsSupported: true,
    providerCompactionSupported: true,
    structuredOutputSupported: true,
    maxOutputTokensLimit: 128_000,
  },
  'openai-compatible': {
    displayName: 'OpenAI compatible',
    reasoning: buildReasoningPolicy(['low', 'medium', 'high'], false, false),
    promptCachingSupported: false,
    promptCachePreferences: [],
    toolUseSupported: true,
    reasoningEffortSupported: false,
    parallelToolCallsSupported: false,
    providerCompactionSupported: false,
    structuredOutputSupported: true,
    maxOutputTokensLimit: 65_536,
  },
  anthropic: {
    displayName: 'Anthropic',
    reasoning: {
      ...buildReasoningPolicy(['low', 'medium', 'high'], true, true),
      thinkingAlwaysOnForSomeModels: true,
    },
    promptCachingSupported: true,
    promptCachePreferences: ['auto', 'stable-prefix', 'off'],
    toolUseSupported: true,
    reasoningEffortSupported: true,
    parallelToolCallsSupported: false,
    providerCompactionSupported: false,
    structuredOutputSupported: false,
    maxOutputTokensLimit: 64_000,
  },
  deepseek: {
    displayName: 'DeepSeek',
    reasoning: buildReasoningPolicy(['low', 'high', 'max'], true, true, 'high'),
    // The vendor caches every request by itself and takes no option to change that.
    promptCachingSupported: true,
    promptCachePreferences: [],
    toolUseSupported: true,
    reasoningEffortSupported: true,
    parallelToolCallsSupported: false,
    providerCompactionSupported: false,
    structuredOutputSupported: false,
    maxOutputTokensLimit: 64_000,
  },
  cursor: {
    // Deprecated, and kept only so an existing connector and the settings it
    // already carries stay readable. Nothing here is offered for new setup.
    displayName: 'Cursor',
    reasoning: buildReasoningPolicy(['low', 'medium', 'high'], true, false),
    promptCachingSupported: false,
    promptCachePreferences: [],
    toolUseSupported: true,
    reasoningEffortSupported: false,
    parallelToolCallsSupported: false,
    providerCompactionSupported: false,
    structuredOutputSupported: false,
    maxOutputTokensLimit: 128_000,
  },
  chatgpt: {
    displayName: 'ChatGPT',
    // xhigh is offered in the UI and clamped to the backend's high on the wire.
    reasoning: buildReasoningPolicy(['low', 'medium', 'high', 'xhigh'], true, true),
    promptCachingSupported: false,
    promptCachePreferences: [],
    toolUseSupported: true,
    reasoningEffortSupported: true,
    parallelToolCallsSupported: true,
    providerCompactionSupported: false,
    structuredOutputSupported: false,
    // The backend takes no max_output_tokens, so the adapter never sends one.
    maxOutputTokensLimit: null,
  },
};

function buildReasoningPolicy(
  supportedEfforts: ReadonlyArray<ReasoningEffort>,
  thinkingToggleSupported: boolean,
  reasoningWithToolsSupported: boolean,
  defaultEffort: ReasoningEffort = 'medium'
): ReasoningPolicy {
  return {
    supportedEfforts,
    defaultEffort,
    maxEffort: supportedEfforts.at(-1),
    thinkingToggleSupported,
    reasoningWithToolsSupported,
  };
}

export function isProviderType(value: string): value is ProviderType {
  return Object.hasOwn(PROVIDER_POLICIES, value);
}

function getProviderSettingsPolicy(provider: ProviderType): ProviderSettingsPolicy {
  return PROVIDER_POLICIES[provider];
}

export function buildProviderSettingsDescriptor(
  provider: ProviderType,
  savedSettings?: Partial<ProviderRuntimeSettings>
): ProviderSettingsDescriptor {
  const policy = getProviderSettingsPolicy(provider);
  return {
    provider,
    displayName: policy.displayName,
    scope: 'provider',
    reasoning: policy.reasoning,
    promptCachingSupported: policy.promptCachingSupported,
    promptCachePreferences: policy.promptCachePreferences,
    ...(policy.promptCacheAlwaysOnForSomeModels ? { promptCacheAlwaysOnForSomeModels: true } : {}),
    toolUseSupported: policy.toolUseSupported,
    reasoningEffortSupported: policy.reasoningEffortSupported,
    parallelToolCallsSupported: policy.parallelToolCallsSupported,
    providerCompactionSupported: policy.providerCompactionSupported,
    structuredOutputSupported: policy.structuredOutputSupported,
    maxOutputTokensLimit: policy.maxOutputTokensLimit,
    settings: normalizeProviderRuntimeSettings(provider, savedSettings),
    deprecated: isDeprecatedProvider(provider),
  };
}

export function normalizeProviderRuntimeSettings(
  provider: ProviderType,
  rawSettings: Partial<ProviderRuntimeSettings> | undefined
): ProviderRuntimeSettings {
  const policy = getProviderSettingsPolicy(provider);
  const reasoningEffort = normalizeReasoningEffort(provider, rawSettings?.reasoningEffort);
  const maxOutputTokens =
    policy.maxOutputTokensLimit === null
      ? undefined
      : normalizePositiveInteger(rawSettings?.maxOutputTokens, policy.maxOutputTokensLimit);

  return {
    provider,
    thinkingEnabled: policy.reasoning.thinkingToggleSupported
      ? (rawSettings?.thinkingEnabled ?? false)
      : false,
    reasoningEffort,
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    maxToolIterations: normalizeToolIterations(rawSettings?.maxToolIterations),
    providerCompactionEnabled: rawSettings?.providerCompactionEnabled ?? true,
    ...(rawSettings?.promptCachePreference &&
    policy.promptCachePreferences.includes(rawSettings.promptCachePreference)
      ? { promptCachePreference: rawSettings.promptCachePreference }
      : {}),
    ...(rawSettings?.parallelToolCallsEnabled !== undefined && policy.toolUseSupported
      ? { parallelToolCallsEnabled: rawSettings.parallelToolCallsEnabled }
      : {}),
  };
}

export function mergeProviderRuntimeSettings(
  provider: ProviderType,
  savedSettings: Partial<ProviderRuntimeSettings> | undefined,
  requestSettings: Partial<ProviderRuntimeSettings>
): ProviderRuntimeSettings {
  return normalizeProviderRuntimeSettings(provider, {
    ...normalizeProviderRuntimeSettings(provider, savedSettings),
    ...requestSettings,
  });
}

/**
 * The provider call options these settings ask for. Every turn builds its
 * config here, so a setting added below reaches the main loop, the non-streamed
 * reply and the subagents alike.
 *
 * @example
 * buildGenerationConfig(runtimeSettings, { parallelToolCallsEnabled: false });
 */
export function buildGenerationConfig(
  settings: ProviderRuntimeSettings,
  overrides: Partial<GenerationConfig> = {}
): GenerationConfig {
  return {
    thinkingEnabled: settings.thinkingEnabled,
    reasoningEffort: settings.reasoningEffort,
    maxOutputTokens: settings.maxOutputTokens,
    promptCachePreference: settings.promptCachePreference,
    parallelToolCallsEnabled: settings.parallelToolCallsEnabled,
    enableProviderCompaction: settings.providerCompactionEnabled,
    ...overrides,
  };
}

function normalizeReasoningEffort(
  provider: ProviderType,
  effort: ReasoningEffort | undefined
): ReasoningEffort {
  const { reasoning } = getProviderSettingsPolicy(provider);
  const requested = effort ?? reasoning.defaultEffort;
  if (provider === 'cursor' && (requested === 'max' || requested === 'xhigh')) {
    return reasoning.defaultEffort;
  }
  return clampReasoningEffort(requested, reasoning);
}

function normalizeToolIterations(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MAX_TOOL_ITERATIONS_DEFAULT;
  return Math.min(MAX_TOOL_ITERATIONS_MAX, Math.max(MAX_TOOL_ITERATIONS_MIN, Math.round(value)));
}

function normalizePositiveInteger(value: number | undefined, maximum: number): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Math.min(maximum, Math.max(1, Math.round(value as number)));
}
