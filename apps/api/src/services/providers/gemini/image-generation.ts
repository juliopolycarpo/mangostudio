/**
 * Gemini image generation service.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getConfig } from '../../../lib/config';
import { throwIfAborted } from '../../../modules/environments/domain/cancellation';
import {
  normalizeGeneratedImageMimeType,
  saveGeneratedImage,
} from '../../generated-images/generated-image-storage';
import { createGeminiClient } from './client';
import { assertGeminiResponse, type GeminiResponseOutcome } from './normalizers';
import { getResolvedGeminiApiKey } from './secret';

interface GeminiImagePart {
  inlineData?: {
    data?: string;
    mimeType?: string;
  };
}

interface GeminiImageResponse extends GeminiResponseOutcome {
  candidates?: ReadonlyArray<{
    finishReason?: unknown;
    content?: { parts?: ReadonlyArray<GeminiImagePart> };
  }>;
  text?: string;
}

function findGeminiInlineImage(
  response: GeminiImageResponse
): GeminiImagePart['inlineData'] | null {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  return parts.find((part) => part.inlineData?.data)?.inlineData ?? null;
}

// Migrated from ESLint
export async function saveGeminiGeneratedImageFromResponse(
  response: GeminiImageResponse
): Promise<string> {
  assertGeminiResponse(response);

  const inlineImage = findGeminiInlineImage(response);
  if (inlineImage?.data) {
    return saveGeneratedImage({
      data: inlineImage.data,
      encoding: 'base64',
      mimeType: inlineImage.mimeType
        ? normalizeGeneratedImageMimeType(inlineImage.mimeType)
        : 'image/png',
    });
  }

  if (response.text) throw new Error(`Model returned text instead of image: ${response.text}`);
  throw new Error('No image returned from Gemini');
}

/**
 * The `imageSize` values each image family accepts, `1K` always among them.
 * https://ai.google.dev/gemini-api/docs/image-generation#aspect-ratios-and-image-size
 */
const IMAGE_SIZES_BY_FAMILY: ReadonlyArray<readonly [family: RegExp, sizes: readonly string[]]> = [
  [/^gemini-3\.1-flash-lite-image/, ['1K']],
  [/^gemini-3\.1-flash-image/, ['512', '1K', '2K', '4K']],
  [/^gemini-(?:3-pro-image|nano-banana)/, ['1K', '2K', '4K']],
];

/**
 * The `imageConfig` for a model, or undefined for a family whose options are not
 * known: Google answers an option a model does not support with an error. A size
 * the model does not offer becomes its default, `1K`.
 *
 * @example
 * buildGeminiImageConfig('gemini-3-pro-image', '4K'); // { aspectRatio: '1:1', imageSize: '4K' }
 */
export function buildGeminiImageConfig(
  modelName: string,
  imageQuality: string
): { aspectRatio: string; imageSize?: string } | undefined {
  const id = modelName.toLowerCase();
  if (id.startsWith('gemini-2.5-flash-image')) return { aspectRatio: '1:1' };
  const sizes = IMAGE_SIZES_BY_FAMILY.find(([family]) => family.test(id))?.[1];
  if (!sizes) return undefined;
  // MangoStudio's setting is `512px`; the API's value is `512`.
  const requested = imageQuality === '512px' ? '512' : imageQuality;
  return { aspectRatio: '1:1', imageSize: sizes.includes(requested) ? requested : '1K' };
}

/**
 * Generates an image using the Gemini API.
 *
 * @param userId - The user ID for key resolution.
 * @param prompt - The user's text prompt.
 * @param systemPrompt - Optional system instruction for the model.
 * @param referenceImageUrl - Optional local URL to a reference image (e.g., /uploads/...).
 * @param imageSize - Image quality/size setting (512px, 1K, 2K, 4K).
 * @param modelName - Gemini model to use.
 * @param client - Prepared Gemini client; created from a resolved key when absent.
 * @param signal - Optional signal to abort a request already in flight.
 * @returns The saved image URL path (e.g., /images/generated-xxx.png).
 */
export async function generateGeminiImage(
  userId: string,
  prompt: string,
  systemPrompt?: string,
  referenceImageUrl?: string,
  imageSize = '1K',
  modelName?: string,
  client?: ReturnType<typeof createGeminiClient>,
  signal?: AbortSignal
): Promise<string> {
  if (!modelName) {
    throw new Error('No Gemini image model was provided.');
  }

  const ai = client ?? createGeminiClient(await getResolvedGeminiApiKey(userId, modelName));

  const uploadsDir = getConfig().uploads.dir;

  const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [
    { text: prompt },
  ];

  if (referenceImageUrl) {
    let base64Data: string;
    let mimeType = 'image/png';

    if (referenceImageUrl.startsWith('/uploads/')) {
      const filePath = join(uploadsDir, referenceImageUrl.replace('/uploads/', ''));
      if (existsSync(filePath)) {
        const buffer = readFileSync(filePath);
        base64Data = buffer.toString('base64');

        const ext = filePath.split('.').pop()?.toLowerCase();
        if (ext === 'jpg' || ext === 'jpeg') mimeType = 'image/jpeg';
        else if (ext === 'webp') mimeType = 'image/webp';
      } else {
        console.warn(`[gemini] Reference image not found: ${filePath}`);
        base64Data = '';
      }
    } else if (referenceImageUrl.startsWith('data:image')) {
      base64Data = referenceImageUrl.includes(',')
        ? referenceImageUrl.split(',')[1]
        : referenceImageUrl;
      mimeType = referenceImageUrl.includes('data:')
        ? referenceImageUrl.split(';')[0].split(':')[1]
        : 'image/jpeg';
    } else {
      base64Data = '';
    }

    if (base64Data) {
      parts.unshift({ inlineData: { data: base64Data, mimeType } });
    }
  }

  const config: Record<string, unknown> = {};

  if (signal) {
    config.abortSignal = signal;
  }

  if (systemPrompt?.trim()) {
    config.systemInstruction = systemPrompt;
  }

  const imageConfig = buildGeminiImageConfig(modelName, imageSize);
  if (imageConfig) config.imageConfig = imageConfig;

  // `@google/genai` 2.x does read `signal.aborted` before dispatch, so this is
  // no longer the only thing standing between a Stop and a paid request — but
  // it is the only one this code owns. Checking once, at the last possible
  // moment, covers every await between the caller's check and here without
  // depending on the SDK to keep that behaviour.
  throwIfAborted(signal, 'Image generation was aborted.');

  const response = await ai.models.generateContent({
    model: modelName,
    contents: { parts },
    config,
  });

  return saveGeminiGeneratedImageFromResponse(response);
}
