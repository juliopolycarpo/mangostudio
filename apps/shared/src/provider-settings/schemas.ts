import Type, { type Static } from 'typebox';

import { MAX_TOOL_ITERATIONS_MAX, MAX_TOOL_ITERATIONS_MIN } from '../agentic-limits';
import { ReadonlyArraySchema } from '../schema-helpers';

export const ProviderTypeSchema = Type.Union([
  Type.Literal('gemini'),
  Type.Literal('openai'),
  Type.Literal('openai-compatible'),
  Type.Literal('anthropic'),
  Type.Literal('deepseek'),
  Type.Literal('cursor'),
  Type.Literal('chatgpt'),
]);

/**
 * Providers MangoStudio no longer owns, kept registered rather than deleted.
 *
 * A deprecated provider advertises no models, refuses execution and accepts no
 * new connector, but stays a recognizable provider type: a chat still carrying
 * one of its model ids has to resolve to a named refusal, not to an
 * unknown-provider crash. Existing connectors and their stored secrets survive.
 *
 * Cursor is here because it is reachable twice with inverted ownership — as a
 * MangoStudio-owned provider, and as an external agent that owns its own tools
 * and approvals. The external path is the supported one.
 */
export const DEPRECATED_PROVIDERS: ReadonlyArray<Static<typeof ProviderTypeSchema>> = ['cursor'];

/** True when this provider is deprecated. // Usage: isDeprecatedProvider('cursor') */
export function isDeprecatedProvider(
  provider: string
): provider is (typeof DEPRECATED_PROVIDERS)[number] {
  return (DEPRECATED_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * True when a stored model id belongs to a deprecated provider.
 *
 * Cursor ids are `cursor/…`. Hiding those providers from the catalog must not
 * rewrite a chat that still carries one — the next turn has to send the stored
 * id so the server can refuse it by name.
 */
export function isDeprecatedModelId(modelId: string): boolean {
  const slash = modelId.indexOf('/');
  if (slash <= 0) return false;
  return isDeprecatedProvider(modelId.slice(0, slash));
}

export const ProviderSettingScopeSchema = Type.Literal('provider');

export const ReasoningEffortSchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh'),
  Type.Literal('max'),
]);

export const PromptCachePreferenceSchema = Type.Union([
  Type.Literal('auto'),
  Type.Literal('stable-prefix'),
  Type.Literal('off'),
]);

export const ReasoningPolicySchema = Type.Object({
  supportedEfforts: ReadonlyArraySchema(ReasoningEffortSchema, { minItems: 1 }),
  defaultEffort: ReasoningEffortSchema,
  maxEffort: Type.Optional(ReasoningEffortSchema),
  thinkingToggleSupported: Type.Boolean(),
  /** Some models cannot stop thinking; with the toggle off they get the lowest effort. */
  thinkingAlwaysOnForSomeModels: Type.Optional(Type.Boolean()),
  reasoningWithToolsSupported: Type.Boolean(),
});

const ProviderSettingsFieldsSchema = {
  thinkingEnabled: Type.Boolean(),
  reasoningEffort: ReasoningEffortSchema,
  maxOutputTokens: Type.Integer({ minimum: 1, maximum: 1_000_000 }),
  maxToolIterations: Type.Integer({
    minimum: MAX_TOOL_ITERATIONS_MIN,
    maximum: MAX_TOOL_ITERATIONS_MAX,
  }),
  providerCompactionEnabled: Type.Boolean(),
  promptCachePreference: PromptCachePreferenceSchema,
  parallelToolCallsEnabled: Type.Boolean(),
};

/**
 * One provider's settings as the hub resolves them. A field is optional only
 * when its absence says something: no limit or preference was chosen, or the
 * provider has none.
 */
export const ProviderRuntimeSettingsSchema = Type.Object({
  provider: ProviderTypeSchema,
  ...ProviderSettingsFieldsSchema,
  maxOutputTokens: Type.Optional(ProviderSettingsFieldsSchema.maxOutputTokens),
  promptCachePreference: Type.Optional(ProviderSettingsFieldsSchema.promptCachePreference),
  parallelToolCallsEnabled: Type.Optional(ProviderSettingsFieldsSchema.parallelToolCallsEnabled),
});

/** The hub merges what it receives, so an omitted field stays as it is stored. */
export const UpdateProviderRuntimeSettingsBodySchema = Type.Partial(
  Type.Object({
    ...ProviderSettingsFieldsSchema,
    /** Null removes the limit, which omitting the field cannot say. */
    maxOutputTokens: Type.Union([ProviderSettingsFieldsSchema.maxOutputTokens, Type.Null()]),
  })
);

export const ProviderSettingsDescriptorSchema = Type.Object({
  provider: ProviderTypeSchema,
  displayName: Type.String(),
  scope: ProviderSettingScopeSchema,
  reasoning: ReasoningPolicySchema,
  promptCachingSupported: Type.Boolean(),
  /** The cache preferences this provider can honour; empty when there is nothing to choose. */
  promptCachePreferences: ReadonlyArraySchema(PromptCachePreferenceSchema),
  /** Some models cache whatever the request says, so "off" does not reach them. */
  promptCacheAlwaysOnForSomeModels: Type.Optional(Type.Boolean()),
  toolUseSupported: Type.Boolean(),
  /** False when no request this provider gets carries the reasoning effort. */
  reasoningEffortSupported: Type.Boolean(),
  /** False when no request carries the parallel tool calls choice. */
  parallelToolCallsSupported: Type.Boolean(),
  /** False when the hub cannot turn the vendor's own context compaction on or off. */
  providerCompactionSupported: Type.Boolean(),
  structuredOutputSupported: Type.Boolean(),
  /** Null when the provider takes no output limit; `maxOutputTokens` is then ignored. */
  maxOutputTokensLimit: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  settings: ProviderRuntimeSettingsSchema,
  /**
   * MangoStudio no longer offers this provider. Not a capability flag: existing
   * connectors and their secrets stay, but execution is refused and new setup
   * is closed. The server is the authority — a client that hid a provider on
   * its own would still be able to POST a connector for it.
   */
  deprecated: Type.Boolean(),
});

export const ProviderSettingsListResponseSchema = Type.Object({
  providers: Type.Array(ProviderSettingsDescriptorSchema),
});

export type ProviderSettingScope = Static<typeof ProviderSettingScopeSchema>;
export type PromptCachePreference = Static<typeof PromptCachePreferenceSchema>;
export type ReasoningPolicy = Static<typeof ReasoningPolicySchema>;
export type ProviderRuntimeSettings = Static<typeof ProviderRuntimeSettingsSchema>;
export type UpdateProviderRuntimeSettingsBody = Static<
  typeof UpdateProviderRuntimeSettingsBodySchema
>;
export type ProviderSettingsDescriptor = Static<typeof ProviderSettingsDescriptorSchema>;
export type ProviderSettingsListResponse = Static<typeof ProviderSettingsListResponseSchema>;
