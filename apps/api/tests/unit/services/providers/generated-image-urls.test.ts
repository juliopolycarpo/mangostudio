import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import OpenAI from 'openai';

import { loadConfigForTest, resetConfig } from '../../../../src/lib/config';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const TMP_DIR = join('/tmp', `mango-provider-image-test-${process.pid}`);

function configureImageDirs(): string {
  const imagesDir = join(TMP_DIR, crypto.randomUUID());
  loadConfigForTest({
    images: { dir: imagesDir },
    uploads: { dir: join(TMP_DIR, 'uploads') },
  });
  return imagesDir;
}

afterEach(() => {
  resetConfig();
  removeFixtureDirSync({ role: 'generated-image-urls', path: TMP_DIR });
});

describe('generated image provider URLs', () => {
  it('stores OpenAI images under /images', async () => {
    const imagesDir = configureImageDirs();
    const { generateOpenAIImage } =
      await import('../../../../src/services/providers/openai/image-generation');
    const capture: { params?: OpenAI.Images.ImageGenerateParamsNonStreaming } = {};

    const fakeClient = {
      images: {
        generate: (params: OpenAI.Images.ImageGenerateParamsNonStreaming) => {
          capture.params = params;
          return Promise.resolve({
            data: [{ b64_json: Buffer.from('png-data').toString('base64') }],
          });
        },
      },
    } as unknown as OpenAI;

    const result = await generateOpenAIImage(fakeClient, {
      userId: 'user-openai',
      prompt: 'make an image',
      modelName: 'gpt-image-1',
    });

    expect(result.imageUrl.startsWith('/images/')).toBe(true);
    expect(existsSync(join(imagesDir, result.imageUrl.replace('/images/', '')))).toBe(true);
    expect(capture.params).toEqual({
      model: 'gpt-image-1',
      prompt: 'make an image',
      size: '1024x1024',
    });
  });

  describe('the size and instructions sent to an images endpoint', () => {
    class RecordingImagesClient {
      sent: OpenAI.Images.ImageGenerateParamsNonStreaming[] = [];
      images = {
        generate: (params: OpenAI.Images.ImageGenerateParamsNonStreaming) => {
          this.sent.push(params);
          return Promise.resolve({ data: [{ b64_json: 'QUJD' }] });
        },
      };
    }

    async function send(request: { modelName: string; imageSize: string; systemPrompt?: string }) {
      configureImageDirs();
      const { generateOpenAIImage } =
        await import('../../../../src/services/providers/openai/image-generation');
      const client = new RecordingImagesClient();
      const result = await generateOpenAIImage(client as unknown as OpenAI, {
        userId: 'user-openai',
        prompt: 'make an image',
        ...request,
      });
      return { params: client.sent[0], result };
    }

    it.each([
      ['gpt-image-2', '1K', '1024x1024', undefined],
      ['gpt-image-2', '2K', '2048x2048', undefined],
      ['gpt-image-2.6-flare', '4K', '2880x2880', undefined],
      ['gpt-image-2', '512px', '1024x1024', '1K'],
      ['gpt-image-1.5', '4K', '1024x1024', '1K'],
    ])('asks %s at %s for %s', async (modelName, imageSize, size, usedImageSize) => {
      const { params, result } = await send({ modelName, imageSize });

      expect(params?.size).toBe(size);
      expect(result.usedImageSize).toBe(usedImageSize);
    });

    it('puts the image system prompt before the prompt', async () => {
      const { params } = await send({
        modelName: 'gpt-image-2',
        imageSize: '1K',
        systemPrompt: ' Watercolour only. ',
      });

      expect(params?.prompt).toBe('Watercolour only.\n\nmake an image');
    });

    it('asks a compatible server for 1024x1024 whatever the model is called', async () => {
      configureImageDirs();
      const { generateImageWithOpenAIClient } =
        await import('../../../../src/services/providers/openai/image-generation');
      const client = new RecordingImagesClient();

      const result = await generateImageWithOpenAIClient(
        () => Promise.resolve({ client: client as unknown as OpenAI }),
        { userId: 'user-openai', prompt: 'x', modelName: 'gpt-image-2', imageSize: '4K' },
        { onlyStandardSize: true }
      );

      expect(client.sent[0]?.size).toBe('1024x1024');
      expect(result.usedImageSize).toBe('1K');
    });
  });

  // Bun ends a quiet connection after 5 minutes, and the SDK then repeats the paid request.
  it('lets an image request stay quiet for longer than the fetch and SDK defaults', async () => {
    configureImageDirs();
    const { generateOpenAIImage } =
      await import('../../../../src/services/providers/openai/image-generation');
    const sentRequests: Array<BunFetchRequestInit | undefined> = [];
    const client = new OpenAI({
      apiKey: 'test-key',
      fetch: (_url, init) => {
        sentRequests.push(init as BunFetchRequestInit | undefined);
        return Promise.resolve(Response.json({ created: 1, data: [{ b64_json: 'QUJD' }] }));
      },
    });

    await generateOpenAIImage(client, {
      userId: 'user-openai',
      prompt: 'make an image',
      modelName: 'gpt-image-1',
    });

    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]).toMatchObject({ timeout: false });
    expect(new Headers(sentRequests[0]?.headers).get('x-stainless-timeout')).toBe('1200');
  });

  it('lets a Gemini image request stay quiet for longer than the fetch default', async () => {
    configureImageDirs();
    const { generateGeminiImage } =
      await import('../../../../src/services/providers/gemini/image-generation');
    const { createGeminiClient } = await import('../../../../src/services/providers/gemini/client');
    const sentRequests: Array<{ url: string; init: BunFetchRequestInit | undefined }> = [];
    const controller = new AbortController();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: BunFetchRequestInit) => {
      sentRequests.push({ url: input instanceof Request ? input.url : input.toString(), init });
      return Promise.resolve(
        Response.json({
          candidates: [
            { content: { parts: [{ inlineData: { data: 'QUJD', mimeType: 'image/png' } }] } },
          ],
        })
      );
    }) as typeof fetch;

    try {
      await generateGeminiImage(
        'user-gemini',
        'make an image',
        undefined,
        undefined,
        '1K',
        'gemini-2.5-flash-image',
        createGeminiClient('test-key'),
        controller.signal
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]?.url).toContain('/v1beta/models/gemini-2.5-flash-image');
    expect(sentRequests[0]?.init).toMatchObject({ timeout: false, method: 'POST' });
    // A Stop still reaches the request.
    controller.abort();
    expect(sentRequests[0]?.init?.signal?.aborted).toBe(true);
  });

  it('downloads DALL-E image URLs into the images directory', async () => {
    const imagesDir = configureImageDirs();
    const { generateOpenAIImage } =
      await import('../../../../src/services/providers/openai/image-generation');
    const originalFetch = globalThis.fetch;
    const capture: { params?: OpenAI.Images.ImageGenerateParamsNonStreaming } = {};

    globalThis.fetch = ((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      expect(url).toBe('https://cdn.openai.test/generated.jpg');
      return Promise.resolve(
        new Response('jpeg-data', { headers: { 'content-type': 'image/jpeg' } })
      );
    }) as typeof fetch;

    try {
      const fakeClient = {
        images: {
          generate: (params: OpenAI.Images.ImageGenerateParamsNonStreaming) => {
            capture.params = params;
            return Promise.resolve({ data: [{ url: 'https://cdn.openai.test/generated.jpg' }] });
          },
        },
      } as unknown as OpenAI;

      const result = await generateOpenAIImage(fakeClient, {
        userId: 'user-openai',
        prompt: 'make a DALL-E image',
        modelName: 'dall-e-3',
      });

      expect(result.imageUrl.startsWith('/images/')).toBe(true);
      expect(readdirSync(imagesDir)).toEqual([result.imageUrl.replace('/images/', '')]);
      expect(result.imageUrl.endsWith('.jpg')).toBe(true);
      expect(capture.params).toEqual({
        model: 'dall-e-3',
        prompt: 'make a DALL-E image',
        size: '1024x1024',
        n: 1,
        response_format: 'url',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('stores OpenAI-compatible client images under /images', async () => {
    const imagesDir = configureImageDirs();
    const { generateOpenAIImage } =
      await import('../../../../src/services/providers/openai/image-generation');

    const fakeCompatibleClient = {
      images: {
        generate: () =>
          Promise.resolve({ data: [{ b64_json: Buffer.from('compat-image').toString('base64') }] }),
      },
    } as unknown as OpenAI;

    const result = await generateOpenAIImage(fakeCompatibleClient, {
      userId: 'user-compat',
      prompt: 'draw a mango',
      modelName: 'gpt-image-1',
    });

    expect(result.imageUrl.startsWith('/images/')).toBe(true);
    expect(existsSync(join(imagesDir, result.imageUrl.replace('/images/', '')))).toBe(true);
  });

  it.each([
    ['jpg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])],
    ['webp', Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8L', 'latin1')],
  ])('names a base64 image .%s after its bytes', async (extension, bytes) => {
    configureImageDirs();
    const { generateOpenAIImage } =
      await import('../../../../src/services/providers/openai/image-generation');
    const fakeCompatibleClient = {
      images: {
        generate: () =>
          Promise.resolve({ data: [{ b64_json: Buffer.from(bytes).toString('base64') }] }),
      },
    } as unknown as OpenAI;

    const { imageUrl } = await generateOpenAIImage(fakeCompatibleClient, {
      userId: 'user-compat',
      prompt: 'draw a mango',
      modelName: 'gpt-image-1',
    });

    expect(imageUrl.split('.').at(-1)).toBe(extension);
  });

  it('stores Gemini images under /images', async () => {
    const imagesDir = configureImageDirs();
    const { saveGeminiGeneratedImageFromResponse } =
      await import('../../../../src/services/providers/gemini/image-generation');

    const imageUrl = await saveGeminiGeneratedImageFromResponse({
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              {
                inlineData: {
                  data: Buffer.from('gemini-image').toString('base64'),
                  mimeType: 'image/png',
                },
              },
            ],
          },
        },
      ],
    });

    expect(imageUrl.startsWith('/images/')).toBe(true);
    expect(existsSync(join(imagesDir, imageUrl.replace('/images/', '')))).toBe(true);
  });
});
