import { describe, expect, it } from 'bun:test';

import {
  MAX_TOOL_ITERATIONS_DEFAULT,
  MAX_TOOL_ITERATIONS_MAX,
} from '@mangostudio/shared/app-settings';
import {
  ProviderSettingsDescriptorSchema,
  ProviderTypeSchema,
} from '@mangostudio/shared/provider-settings';
import Value from 'typebox/value';

import {
  buildGenerationConfig,
  buildProviderSettingsDescriptor,
  isProviderType,
  mergeProviderRuntimeSettings,
  normalizeProviderRuntimeSettings,
} from '../../../../src/services/providers/core/provider-settings-policy';
import { toDeepSeekModelInfo } from '../../../../src/services/providers/deepseek/model-catalog';
import { normalizeDeepSeekReasoningEffort } from '../../../../src/services/providers/deepseek/normalizers';

describe('provider settings policy', () => {
  it('offers the DeepSeek efforts and maps stored ones as DeepSeek does', () => {
    const { reasoning } = buildProviderSettingsDescriptor('deepseek');
    expect(reasoning.supportedEfforts).toEqual(['low', 'high', 'max']);
    expect(reasoning.defaultEffort).toBe('high');

    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(
        normalizeProviderRuntimeSettings('deepseek', { reasoningEffort: effort }).reasoningEffort,
        `expected the effort DeepSeek uses for a stored ${effort}`
      ).toBe(normalizeDeepSeekReasoningEffort(effort));
    }
  });

  it('normalizes unsupported Anthropic efforts to its maximum supported effort', () => {
    expect(normalizeProviderRuntimeSettings('anthropic', { reasoningEffort: 'max' })).toMatchObject(
      {
        reasoningEffort: 'high',
      }
    );
  });

  it('allows OpenAI xhigh without DeepSeek-specific mapping', () => {
    const descriptor = buildProviderSettingsDescriptor('openai', {
      reasoningEffort: 'xhigh',
    });

    expect(descriptor.reasoning.supportedEfforts).toContain('xhigh');
    expect(descriptor.settings.reasoningEffort).toBe('xhigh');
  });

  it('says only for Anthropic that some models cannot stop thinking', () => {
    const flag = (provider: 'anthropic' | 'openai') =>
      buildProviderSettingsDescriptor(provider, {}).reasoning.thinkingAlwaysOnForSomeModels;

    expect(flag('anthropic')).toBe(true);
    expect(flag('openai')).toBeUndefined();
  });

  it('leaves thinking off for every provider until the user turns it on', () => {
    const providers = [
      'gemini',
      'openai',
      'openai-compatible',
      'anthropic',
      'deepseek',
      'cursor',
      'chatgpt',
    ] as const;

    expect(
      providers.filter((provider) => normalizeProviderRuntimeSettings(provider, {}).thinkingEnabled)
    ).toEqual([]);
  });

  it('answers every provider with settings that satisfy the response contract', () => {
    const providers = ProviderTypeSchema.anyOf.map((literal) => literal.const);

    expect(
      providers.filter(
        (provider) =>
          !Value.Check(ProviderSettingsDescriptorSchema, buildProviderSettingsDescriptor(provider))
      )
    ).toEqual([]);
  });

  it('recognizes the contract provider types and no inherited property name', () => {
    const providers = ProviderTypeSchema.anyOf.map((literal) => literal.const);

    expect(providers.filter((provider) => !isProviderType(provider))).toEqual([]);
    expect(['', 'mistral', 'toString', '__proto__'].filter(isProviderType)).toEqual([]);
  });

  it('reports DeepSeek caching as its model catalog does, with nothing to choose', () => {
    const descriptor = buildProviderSettingsDescriptor('deepseek');

    expect(toDeepSeekModelInfo('deepseek-v4-pro').capabilities.promptCaching).toBe(true);
    expect(descriptor.promptCachingSupported).toBe(true);
    expect(descriptor.promptCachePreferences).toEqual([]);
  });

  it('lets request settings override saved defaults', () => {
    const settings = mergeProviderRuntimeSettings(
      'deepseek',
      { provider: 'deepseek', reasoningEffort: 'max', maxToolIterations: 5 },
      { provider: 'deepseek', reasoningEffort: 'high', maxToolIterations: 2 }
    );

    expect(settings.reasoningEffort).toBe('high');
    expect(settings.maxToolIterations).toBe(2);
  });

  it('defaults and clamps tool iteration limits for frontier-scale runs', () => {
    expect(normalizeProviderRuntimeSettings('openai', {}).maxToolIterations).toBe(
      MAX_TOOL_ITERATIONS_DEFAULT
    );
    expect(
      normalizeProviderRuntimeSettings('openai', { maxToolIterations: 2_000 }).maxToolIterations
    ).toBe(MAX_TOOL_ITERATIONS_MAX);
  });

  it('offers no max output tokens for ChatGPT, whose backend takes no limit', () => {
    const descriptor = buildProviderSettingsDescriptor('chatgpt', { maxOutputTokens: 4096 });

    expect(descriptor.maxOutputTokensLimit).toBeNull();
    expect(descriptor.settings).not.toHaveProperty('maxOutputTokens');
  });

  it('caps max output tokens at the provider limit', () => {
    expect(
      normalizeProviderRuntimeSettings('anthropic', { maxOutputTokens: 1_000_000 }).maxOutputTokens
    ).toBe(64_000);
  });

  it('builds a generation config that carries every setting a provider call reads', () => {
    const settings = normalizeProviderRuntimeSettings('openai', {
      thinkingEnabled: false,
      reasoningEffort: 'low',
      maxOutputTokens: 900,
      providerCompactionEnabled: false,
      promptCachePreference: 'off',
      parallelToolCallsEnabled: true,
    });

    expect(buildGenerationConfig(settings)).toEqual({
      thinkingEnabled: false,
      reasoningEffort: 'low',
      maxOutputTokens: 900,
      enableProviderCompaction: false,
      promptCachePreference: 'off',
      parallelToolCallsEnabled: true,
    });
    expect(
      buildGenerationConfig(settings, {
        parallelToolCallsEnabled: false,
        providerCompactionThreshold: 0.8,
      })
    ).toMatchObject({ parallelToolCallsEnabled: false, providerCompactionThreshold: 0.8 });
  });

  it('normalizes unsupported cursor efforts to medium', () => {
    expect(normalizeProviderRuntimeSettings('cursor', { reasoningEffort: 'max' })).toMatchObject({
      reasoningEffort: 'medium',
    });
    expect(normalizeProviderRuntimeSettings('cursor', { reasoningEffort: 'xhigh' })).toMatchObject({
      reasoningEffort: 'medium',
    });
  });

  // Still described, because an existing connector's settings page still
  // renders from this descriptor. What changed is that it now says so.
  it('marks the deprecated Cursor descriptor while keeping its settings readable', () => {
    const descriptor = buildProviderSettingsDescriptor('cursor', { reasoningEffort: 'high' });

    expect(descriptor.deprecated).toBe(true);
    expect(descriptor.reasoning.supportedEfforts).toEqual(['low', 'medium', 'high']);
    expect(descriptor.settings.reasoningEffort).toBe('high');
    expect(descriptor.toolUseSupported).toBe(true);
    expect(descriptor.reasoning.reasoningWithToolsSupported).toBe(false);
  });

  it('leaves every supported provider undeprecated', () => {
    for (const provider of ['gemini', 'openai', 'anthropic', 'deepseek', 'chatgpt'] as const) {
      expect(buildProviderSettingsDescriptor(provider).deprecated).toBe(false);
    }
  });
});

describe('the settings each provider offers', () => {
  // [effort, parallel tool calls, compaction]: what the provider's requests carry.
  it.each([
    ['gemini', true, false, false],
    ['openai', true, true, true],
    ['openai-compatible', false, false, false],
    ['anthropic', true, false, false],
    ['deepseek', true, false, false],
    ['chatgpt', true, true, false],
  ] as const)(
    'offers %s only what its requests carry',
    (provider, effort, parallel, compaction) => {
      expect(buildProviderSettingsDescriptor(provider)).toMatchObject({
        reasoningEffortSupported: effort,
        parallelToolCallsSupported: parallel,
        providerCompactionSupported: compaction,
      });
    }
  );
});
