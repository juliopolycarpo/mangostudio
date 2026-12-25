import { describe, expect, it } from 'bun:test';

import Value from 'typebox/value';

import {
  clampReasoningEffort,
  DEPRECATED_PROVIDERS,
  isDeprecatedModelId,
  isDeprecatedProvider,
  ProviderRuntimeSettingsSchema,
  ProviderSettingsDescriptorSchema,
  ReasoningEffortSchema,
  UpdateProviderRuntimeSettingsBodySchema,
} from '../../src/provider-settings';

describe('clampReasoningEffort', () => {
  const policy = {
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    maxEffort: 'high',
  } as const;

  it('keeps an effort the provider takes', () => {
    expect(clampReasoningEffort('low', policy)).toBe('low');
  });

  it('lowers the two highest efforts to the most the provider takes', () => {
    expect(clampReasoningEffort('xhigh', policy)).toBe('high');
    expect(clampReasoningEffort('max', policy)).toBe('high');
  });

  it('does not raise xhigh to max', () => {
    expect(
      clampReasoningEffort('xhigh', {
        supportedEfforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        maxEffort: 'max',
      })
    ).toBe('high');
  });

  it('uses the default for any other effort the provider lacks', () => {
    expect(
      clampReasoningEffort('low', {
        supportedEfforts: ['high', 'max'],
        defaultEffort: 'high',
        maxEffort: 'max',
      })
    ).toBe('high');
  });
});

describe('provider settings contracts', () => {
  it('accepts every shared reasoning effort', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(Value.Check(ReasoningEffortSchema, effort)).toBe(true);
    }
  });

  it('accepts frontier-scale tool iteration limits', () => {
    expect(
      Value.Check(UpdateProviderRuntimeSettingsBodySchema, {
        maxToolIterations: 1_000,
      })
    ).toBe(true);
  });

  it('rejects invalid update ranges', () => {
    expect(
      Value.Check(UpdateProviderRuntimeSettingsBodySchema, {
        maxToolIterations: 1_001,
      })
    ).toBe(false);
    expect(
      Value.Check(UpdateProviderRuntimeSettingsBodySchema, {
        maxOutputTokens: 0,
      })
    ).toBe(false);
  });

  it('requires in the response only the fields the hub always fills', () => {
    const settings: Record<string, unknown> = {
      provider: 'openai',
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxOutputTokens: 4_096,
      maxToolIterations: 10,
      providerCompactionEnabled: true,
      promptCachePreference: 'auto',
      parallelToolCallsEnabled: true,
    };
    const required = Object.keys(settings).filter((field) => {
      const { [field]: _omitted, ...rest } = settings;
      return !Value.Check(ProviderRuntimeSettingsSchema, rest);
    });

    expect(Value.Check(ProviderRuntimeSettingsSchema, settings)).toBe(true);
    expect(required).toEqual([
      'provider',
      'thinkingEnabled',
      'reasoningEffort',
      'maxToolIterations',
      'providerCompactionEnabled',
    ]);
  });

  it('requires no field in an update, and checks each one it is given', () => {
    const invalidUpdates = [
      { thinkingEnabled: 'on' },
      { reasoningEffort: 'extreme' },
      { maxOutputTokens: 1_000_001 },
      { maxToolIterations: 1.5 },
      { providerCompactionEnabled: 1 },
      { promptCachePreference: 'always' },
      { parallelToolCallsEnabled: null },
    ];

    expect(Value.Check(UpdateProviderRuntimeSettingsBodySchema, {})).toBe(true);
    expect(
      invalidUpdates.filter((body) => Value.Check(UpdateProviderRuntimeSettingsBodySchema, body))
    ).toEqual([]);
  });

  it('validates a provider descriptor response shape', () => {
    const descriptor = {
      provider: 'openai',
      displayName: 'OpenAI',
      scope: 'provider',
      reasoning: {
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        maxEffort: 'xhigh',
        thinkingToggleSupported: true,
        reasoningWithToolsSupported: true,
      },
      promptCachingSupported: true,
      promptCachePreferences: ['auto', 'stable-prefix', 'off'],
      toolUseSupported: true,
      reasoningEffortSupported: true,
      parallelToolCallsSupported: true,
      providerCompactionSupported: true,
      structuredOutputSupported: true,
      maxOutputTokensLimit: 128000,
      settings: {
        provider: 'openai',
        thinkingEnabled: true,
        reasoningEffort: 'xhigh',
        maxToolIterations: 10,
        providerCompactionEnabled: true,
      },
      deprecated: false,
    };

    expect(Value.Check(ProviderSettingsDescriptorSchema, descriptor)).toBe(true);
    // Null means the provider takes no output limit, so there is nothing to set.
    expect(
      Value.Check(ProviderSettingsDescriptorSchema, { ...descriptor, maxOutputTokensLimit: null })
    ).toBe(true);
    expect(
      Value.Check(ProviderSettingsDescriptorSchema, { ...descriptor, maxOutputTokensLimit: 0 })
    ).toBe(false);
  });

  // The Cursor descriptor is still described — an existing connector's settings
  // page renders from it — and now says the provider is deprecated. `deprecated`
  // is required rather than optional so a server that forgot to set it fails
  // validation instead of quietly reading as "supported".
  it('describes the deprecated Cursor provider', () => {
    expect(
      Value.Check(ProviderSettingsDescriptorSchema, {
        provider: 'cursor',
        displayName: 'Cursor',
        scope: 'provider',
        reasoning: {
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          thinkingToggleSupported: true,
          reasoningWithToolsSupported: false,
        },
        promptCachingSupported: false,
        promptCachePreferences: [],
        toolUseSupported: true,
        reasoningEffortSupported: true,
        parallelToolCallsSupported: true,
        providerCompactionSupported: true,
        structuredOutputSupported: false,
        maxOutputTokensLimit: 128000,
        settings: {
          provider: 'cursor',
          thinkingEnabled: true,
          reasoningEffort: 'medium',
          maxToolIterations: 10,
          providerCompactionEnabled: true,
        },
        deprecated: true,
      })
    ).toBe(true);
  });

  it('rejects a descriptor that omits the deprecation flag', () => {
    expect(
      Value.Check(ProviderSettingsDescriptorSchema, {
        provider: 'cursor',
        displayName: 'Cursor',
        scope: 'provider',
        reasoning: {
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          thinkingToggleSupported: true,
          reasoningWithToolsSupported: false,
        },
        promptCachingSupported: false,
        promptCachePreferences: [],
        toolUseSupported: true,
        reasoningEffortSupported: true,
        parallelToolCallsSupported: true,
        providerCompactionSupported: true,
        structuredOutputSupported: false,
        maxOutputTokensLimit: 128000,
        settings: {
          provider: 'cursor',
          thinkingEnabled: true,
          reasoningEffort: 'medium',
          maxToolIterations: 10,
          providerCompactionEnabled: true,
        },
      })
    ).toBe(false);
  });

  it('names Cursor, and only Cursor, as deprecated', () => {
    expect([...DEPRECATED_PROVIDERS]).toEqual(['cursor']);
    expect(isDeprecatedProvider('cursor')).toBe(true);
    expect(isDeprecatedProvider('openai')).toBe(false);
  });

  it('recognizes stored Cursor model ids even without a catalog entry', () => {
    expect(isDeprecatedModelId('cursor/composer-2.5')).toBe(true);
    expect(isDeprecatedModelId('cursor/auto')).toBe(true);
    expect(isDeprecatedModelId('gpt-4o')).toBe(false);
    expect(isDeprecatedModelId('cursor')).toBe(false);
  });
});
