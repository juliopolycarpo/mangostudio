/**
 * Files a DeepSeek model takes: images, inline in Chat Completions messages.
 * https://api-docs.deepseek.com/guides/vision
 */

import { type AttachmentRoute, OPENAI_IMAGE_TYPES } from '../core/attachment-content';

const MIB = 1024 * 1024;

export const DEEPSEEK_ATTACHMENTS: AttachmentRoute = {
  kinds: ['image'],
  // The documented list is the same as OpenAI's.
  imageTypes: OPENAI_IMAGE_TYPES,
  // `deepseek-v4-pro` takes no images.
  knownModelsOnly: true,
  limits: {
    imageSidePixels: (imageCount) => (imageCount >= 15 ? 4096 : 8192),
    // The request body may hold 48 MiB; the rest is for the conversation.
    totalBase64Bytes: 40 * MIB,
  },
};

/** The Flash names; requests to the retired ones are served by the current Flash model. */
const VISION_MODEL_IDS: ReadonlySet<string> = new Set([
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
]);

/** Whether DeepSeek documents image input for a model. // Usage: acceptsDeepSeekImages('deepseek-flash') */
export function acceptsDeepSeekImages(modelId: string): boolean {
  return VISION_MODEL_IDS.has(modelId);
}
