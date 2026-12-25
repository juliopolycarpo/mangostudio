import { describe, expect, it } from 'bun:test';

import { anthropicProvider } from '../../../../src/services/providers/anthropic';
import { chatGptProvider } from '../../../../src/services/providers/chatgpt';
import { deepSeekProvider } from '../../../../src/services/providers/deepseek';
import { geminiProvider } from '../../../../src/services/providers/gemini';
import { openAIProvider } from '../../../../src/services/providers/openai';
import { openAICompatibleProvider } from '../../../../src/services/providers/openai-compatible';
import { includeKnownOpenAIImageModels } from '../../../../src/services/providers/openai/model-catalog';
import type { ModelInfo } from '../../../../src/services/providers/types';

function makeTextModel(modelId: string): ModelInfo {
  return {
    modelId,
    displayName: modelId,
    provider: 'openai',
    capabilities: {
      text: true,
      image: false,
      streaming: true,
      reasoning: false,
      tools: true,
      statefulContinuation: true,
      promptCaching: true,
      parallelToolCalls: true,
      reasoningWithTools: false,
      structuredOutput: true,
    },
  };
}

describe('includeKnownOpenAIImageModels', () => {
  it('adds documented OpenAI image models when /models omits them', () => {
    const models = includeKnownOpenAIImageModels([makeTextModel('gpt-4o')]);

    // Without the ones OpenAI shut down or deprecated (dall-e-*, gpt-image-1*, gpt-image-2):
    // https://developers.openai.com/api/docs/deprecations
    expect(models.map((model) => model.modelId)).toEqual([
      'gpt-4o',
      'gpt-image-2.6-sunburst',
      'gpt-image-2.6-flare',
      'gpt-image-2.5-sunburst',
      'gpt-image-2.5-flare',
    ]);

    const imageModel = models.find((model) => model.modelId === 'gpt-image-2.6-flare');
    expect(imageModel?.capabilities?.image).toBe(true);
    expect(imageModel?.capabilities?.text).toBe(false);
    expect(imageModel?.capabilities?.streaming).toBe(false);
  });

  it('does not duplicate image models returned by OpenAI', () => {
    const models = includeKnownOpenAIImageModels([makeTextModel('gpt-image-2.6-flare')]);
    const matchingModels = models.filter((model) => model.modelId === 'gpt-image-2.6-flare');

    expect(matchingModels).toHaveLength(1);
  });
});

describe('describeUnlistedModel', () => {
  it.each([
    { provider: anthropicProvider, modelId: 'claude-sonnet-4-5', limit: 200_000 },
    { provider: chatGptProvider, modelId: 'gpt-5.5', limit: 272_000 },
    { provider: deepSeekProvider, modelId: 'deepseek-v4-flash', limit: 1_048_576 },
    { provider: geminiProvider, modelId: 'gemini-2.5-pro', limit: undefined },
    { provider: openAIProvider, modelId: 'gpt-5.5', limit: 1_048_576 },
    { provider: openAICompatibleProvider, modelId: 'qwen-max', limit: undefined },
  ])('$provider.providerType keeps text and tools for $modelId', ({ provider, modelId, limit }) => {
    expect(provider.describeUnlistedModel?.(modelId)).toMatchObject({
      modelId,
      provider: provider.providerType,
      capabilities: { text: true, image: false, tools: true },
    });
    expect(provider.describeUnlistedModel?.(modelId).inputTokenLimit).toBe(limit);
  });

  it.each([openAIProvider, openAICompatibleProvider, geminiProvider])(
    '$providerType describes a retired image model as one',
    (provider) => {
      expect(provider.describeUnlistedModel?.('gpt-image-1')).toMatchObject({
        capabilities: { text: false, image: true, tools: false },
      });
    }
  );
});
