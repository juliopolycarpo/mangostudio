import { describe, expect, it } from 'bun:test';

import type { createGeminiClient } from '../../../../src/services/providers/gemini/client';
import {
  buildGeminiImageConfig,
  generateGeminiImage,
} from '../../../../src/services/providers/gemini/image-generation';

describe('buildGeminiImageConfig', () => {
  // https://ai.google.dev/gemini-api/docs/image-generation#aspect-ratios-and-image-size
  it.each([
    ['gemini-nano-banana-3', '4K', '4K'],
    ['gemini-nano-banana-2.1', '2K', '2K'],
    ['gemini-nano-banana-3', '512px', '1K'],
    ['gemini-3-pro-image', '4K', '4K'],
    ['gemini-3-pro-image-preview', '512px', '1K'],
    ['gemini-3.1-flash-image', '4K', '4K'],
    ['gemini-3.1-flash-image', '512px', '512'],
    ['gemini-3.1-flash-image-preview', '512px', '512'],
    ['gemini-3.1-flash-lite-image', '4K', '1K'],
    ['gemini-3-pro-image', 'HD', '1K'],
  ])('asks %s for %s as %s', (modelName, imageQuality, imageSize) => {
    expect(buildGeminiImageConfig(modelName, imageQuality)).toEqual({
      aspectRatio: '1:1',
      imageSize,
    });
  });

  it('sends no size to a model without that option, and nothing to an unknown one', () => {
    expect(buildGeminiImageConfig('gemini-2.5-flash-image', '4K')).toEqual({ aspectRatio: '1:1' });
    expect(buildGeminiImageConfig('gemini-9-future-image', '4K')).toBeUndefined();
  });
});

/** Records the request `generateGeminiImage` sends and answers with a tiny image. */
class RecordingGeminiImageClient {
  readonly configs: Array<Record<string, unknown> | undefined> = [];
  readonly models = {
    generateContent: (request: { config?: Record<string, unknown> }) => {
      this.configs.push(request.config);
      return Promise.resolve({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ inlineData: { data: 'aGk=', mimeType: 'image/png' } }] },
          },
        ],
      });
    },
  };

  /** The SDK surface `generateGeminiImage` uses, without the rest of the client. */
  asClient(): ReturnType<typeof createGeminiClient> {
    return this as unknown as ReturnType<typeof createGeminiClient>;
  }
}

describe('generateGeminiImage', () => {
  it('puts the requested quality in the request', async () => {
    const client = new RecordingGeminiImageClient();
    await generateGeminiImage(
      'user-gemini-image-config',
      'Paint mangoes',
      undefined,
      undefined,
      '4K',
      'gemini-3-pro-image',
      client.asClient()
    );
    expect(client.configs).toMatchObject([
      { imageConfig: { aspectRatio: '1:1', imageSize: '4K' } },
    ]);
  });
});
