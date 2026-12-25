/**
 * What one OpenAI request takes, in either API:
 * https://developers.openai.com/api/docs/guides/images-vision and
 * https://developers.openai.com/api/docs/guides/file-inputs
 */

import type { AttachmentLimits } from '../core/attachment-content';

const OPENAI_LIMITS: AttachmentLimits = {
  // 50 MB of files, images aside, as their length in base64.
  documents: { kinds: ['pdf', 'text'], base64Bytes: Math.ceil(50_000_000 / 3) * 4 },
  // The request may hold 512 MB; the rest is for the conversation.
  totalBase64Bytes: 500_000_000,
};

/**
 * Models documented to take an image at its own size when a request names no
 * `detail`, and to reject one above the patch limit. Earlier models scale it
 * down, and how later ones size it is not documented: the vendor decides there.
 */
const UNSCALED_IMAGE_MODELS = /^gpt-(?:6-astra|5\.6-(?:sol|terra|luna))(?:-\d|$)/;

/** // Usage: getOpenAIAttachmentLimits('gpt-5.6-sol').imagePatches // 30000 */
export function getOpenAIAttachmentLimits(modelId: string): AttachmentLimits {
  return UNSCALED_IMAGE_MODELS.test(modelId)
    ? { ...OPENAI_LIMITS, imagePatches: 30_000 }
    : OPENAI_LIMITS;
}
