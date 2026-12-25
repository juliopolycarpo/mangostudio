/** What each listed model is known to accept, read from what its vendor publishes. */

import { describe, expect, it } from 'bun:test';

import { toDeepSeekModelInfo } from '../../../../src/services/providers/deepseek/model-catalog';
import {
  getCompatibleAttachmentRoute,
  readImageInput,
} from '../../../../src/services/providers/openai-compatible/attachments';

const OPENROUTER = 'https://openrouter.ai/api/v1';
const MISTRAL = 'https://api.mistral.ai/v1';
const DEEPSEEK = 'https://api.deepseek.com/v1';
const LOCAL = 'http://localhost:8000/v1';

describe('image input of a listed model', () => {
  it.each([
    {
      model: { id: 'vision', architecture: { input_modalities: ['text', 'image'] } },
      baseUrl: OPENROUTER,
      expected: true,
    },
    {
      model: { id: 'text', architecture: { input_modalities: ['text'] } },
      baseUrl: OPENROUTER,
      expected: false,
    },
    { model: { id: 'pixtral', capabilities: { vision: true } }, baseUrl: MISTRAL, expected: true },
    {
      model: { id: 'codestral', capabilities: { vision: false } },
      baseUrl: MISTRAL,
      expected: false,
    },
    { model: { id: 'deepseek-flash' }, baseUrl: DEEPSEEK, expected: true },
    { model: { id: 'deepseek-v4-pro' }, baseUrl: DEEPSEEK, expected: false },
    { model: { id: 'llava' }, baseUrl: LOCAL, expected: undefined },
    {
      model: { id: 'odd', architecture: null, capabilities: null },
      baseUrl: LOCAL,
      expected: undefined,
    },
  ])('$model.id at $baseUrl: $expected', ({ model, baseUrl, expected }) => {
    expect(readImageInput(model, baseUrl)).toBe(expected);
  });

  it.each([
    { modelId: 'deepseek-flash', expected: true },
    { modelId: 'deepseek-v4-flash', expected: true },
    { modelId: 'deepseek-v4-pro', expected: false },
  ])('the DeepSeek catalog records $expected for $modelId', ({ modelId, expected }) => {
    expect(toDeepSeekModelInfo(modelId).capabilities.imageInput).toBe(expected);
  });

  it("a connector at DeepSeek's own endpoint keeps DeepSeek's limits", () => {
    expect(getCompatibleAttachmentRoute(DEEPSEEK).limits?.imageSidePixels?.(15)).toBe(4096);
    expect(getCompatibleAttachmentRoute(LOCAL).limits).toBeUndefined();
  });
});
