/**
 * Gemini image generation service.
 */

import { throwIfAborted } from '../../../modules/environments/domain/cancellation';
import {
  normalizeGeneratedImageMimeType,
  saveGeneratedImage,
} from '../../generated-images/generated-image-storage';
import type { ReferenceImage } from '../types';
import { createGeminiClient } from './client';
import { assertGeminiResponse, type GeminiResponseOutcome } from './normalizers';
import { getResolvedGeminiApiKey } from './secret';

/** https://ai.google.dev/gemini-api/docs/image-understanding#supported-formats */
export const GEMINI_REFERENCE_IMAGE_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
];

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
 * Generates an image using the Gemini API.
 *
 * @param userId - The user ID for key resolution.
 * @param prompt - The user's text prompt.
 * @param systemPrompt - Optional system instruction for the model.
 * @param referenceImage - Optional image the model starts from.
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
  referenceImage?: ReferenceImage,
  imageSize = '1K',
  modelName?: string,
  client?: ReturnType<typeof createGeminiClient>,
  signal?: AbortSignal
): Promise<string> {
  if (!modelName) {
    throw new Error('No Gemini image model was provided.');
  }

  const ai = client ?? createGeminiClient(await getResolvedGeminiApiKey(userId, modelName));

  const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [
    { text: prompt },
  ];

  if (referenceImage) {
    parts.unshift({
      inlineData: { data: referenceImage.base64, mimeType: referenceImage.mimeType },
    });
  }

  const config: Record<string, unknown> = {};

  if (signal) {
    config.abortSignal = signal;
  }

  if (systemPrompt?.trim()) {
    config.systemInstruction = systemPrompt;
  }

  if (
    modelName === 'gemini-3.1-flash-image-preview' ||
    modelName === 'gemini-3-pro-image-preview'
  ) {
    let finalImageSize = imageSize;
    if (modelName === 'gemini-3-pro-image-preview' && imageSize === '512px') {
      finalImageSize = '1K';
    }
    config.imageConfig = { aspectRatio: '1:1', imageSize: finalImageSize };
  } else if (modelName === 'gemini-2.5-flash-image') {
    config.imageConfig = { aspectRatio: '1:1' };
  }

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
