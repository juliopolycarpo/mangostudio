/**
 * Image generation through OpenAI's images endpoint and servers compatible with it.
 */

import { isImageModelId } from '@mangostudio/shared/utils/model-detection';
import type OpenAI from 'openai';

import {
  normalizeGeneratedImageMimeType,
  saveGeneratedImage,
} from '../../generated-images/generated-image-storage';
import { IMAGE_REQUEST_TIMEOUT_MS } from '../core/generation-deadline';
import { asModelNotOffered } from '../core/model-not-offered';
import type { ImageGenerationRequest, ImageGenerationResult } from '../types';

interface OpenAIClientRuntimeLike {
  readonly client: OpenAI;
}

interface OpenAIImageOptions {
  /**
   * Ask for 1024x1024 whatever the model is called: the one size a self-hosted
   * compatible server can be relied on to accept.
   */
  onlyStandardSize?: boolean;
}

interface GenerateImageWithOpenAIClientOptions extends OpenAIImageOptions {
  validateModelBeforeRuntime?: boolean;
}

/** The size every image model accepts, OpenAI's and compatible ones. */
const STANDARD_SIZE = '1024x1024';

/**
 * Square sizes above the standard one. GPT Image 2 and later take any size with
 * edges in multiples of 16 up to 3840 and 655,360 to 8,294,400 pixels in total,
 * so the largest square is 2880x2880 and 512px is too small.
 * https://developers.openai.com/api/docs/guides/image-generation#customize-image-output
 */
const LARGE_SQUARE_SIZES: Readonly<Record<string, string>> = {
  '2K': '2048x2048',
  '4K': '2880x2880',
};

/**
 * The `size` for a quality preset, and the preset that was used when the model
 * does not offer the requested one.
 *
 * @example
 * resolveOpenAIImageSize('gpt-image-2.6-flare', '2K'); // { size: '2048x2048' }
 * resolveOpenAIImageSize('gpt-image-1.5', '2K'); // { size: '1024x1024', usedImageSize: '1K' }
 */
export function resolveOpenAIImageSize(
  modelName: string,
  imageSize = '1K',
  { onlyStandardSize = false }: OpenAIImageOptions = {}
): { size: string; usedImageSize?: string } {
  if (imageSize === '1K') return { size: STANDARD_SIZE };
  const takesAnySize = !onlyStandardSize && /^gpt-image-2(?!\d)/.test(modelName.toLowerCase());
  const large = takesAnySize ? LARGE_SQUARE_SIZES[imageSize] : undefined;
  return large ? { size: large } : { size: STANDARD_SIZE, usedImageSize: '1K' };
}

function alwaysReturnsBase64(modelName: string): boolean {
  const id = modelName.toLowerCase();
  return id.startsWith('gpt-image') || id.startsWith('chatgpt-image');
}

export async function generateOpenAIImage(
  client: OpenAI,
  req: ImageGenerationRequest,
  options: OpenAIImageOptions = {}
): Promise<ImageGenerationResult> {
  if (!isImageModelId(req.modelName)) {
    throw new Error(`Image generation is not supported by model "${req.modelName}".`);
  }

  const returnsBase64 = alwaysReturnsBase64(req.modelName);
  const { size, ...used } = resolveOpenAIImageSize(req.modelName, req.imageSize, options);
  // The images endpoint has no field for a system prompt, so it leads the prompt.
  const systemPrompt = req.systemPrompt?.trim();
  const prompt = systemPrompt ? `${systemPrompt}\n\n${req.prompt}` : req.prompt;

  // GPT image models always return base64 and reject response_format.
  const params: OpenAI.Images.ImageGenerateParamsNonStreaming = returnsBase64
    ? { model: req.modelName, prompt, size }
    : { model: req.modelName, prompt, size, n: 1, response_format: 'url' };

  const response = await client.images
    .generate(params, {
      signal: req.signal,
      timeout: IMAGE_REQUEST_TIMEOUT_MS,
      // Without this Bun ends the quiet connection, and the SDK repeats the paid request.
      fetchOptions: { timeout: false },
    })
    .catch((error: unknown) => {
      throw asModelNotOffered(req.modelName, error) ?? error;
    });

  const data = response.data?.[0];

  if (data?.b64_json) {
    return {
      imageUrl: await saveGeneratedImage({
        data: data.b64_json,
        encoding: 'base64',
        mimeType: 'image/png',
      }),
      ...used,
    };
  }
  if (data?.url) {
    const imageResponse = await fetch(data.url, { signal: req.signal });
    if (!imageResponse.ok) {
      throw new Error('Failed to download generated image from OpenAI CDN.');
    }
    const mimeType = normalizeGeneratedImageMimeType(
      imageResponse.headers.get('content-type')?.split(';')[0] ?? 'image/png'
    );

    return {
      imageUrl: await saveGeneratedImage({
        data: await imageResponse.arrayBuffer(),
        mimeType,
      }),
      ...used,
    };
  }
  throw new Error(`No image data returned from OpenAI API for model "${req.modelName}".`);
}

export async function generateImageWithOpenAIClient<Runtime extends OpenAIClientRuntimeLike>(
  prepareRuntime: (userId: string, modelName?: string) => Promise<Runtime>,
  req: ImageGenerationRequest,
  { validateModelBeforeRuntime, ...options }: GenerateImageWithOpenAIClientOptions = {}
): Promise<ImageGenerationResult> {
  if (validateModelBeforeRuntime && !isImageModelId(req.modelName)) {
    throw new Error(`Image generation is not supported by model "${req.modelName}".`);
  }

  const { client } = await prepareRuntime(req.userId, req.modelName);
  return generateOpenAIImage(client, req, options);
}
