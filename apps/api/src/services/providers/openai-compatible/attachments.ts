/**
 * Files an OpenAI-compatible endpoint takes, and which of its models take them.
 */

import { type AttachmentRoute, OPENAI_IMAGE_TYPES } from '../core/attachment-content';
import { acceptsDeepSeekImages, DEEPSEEK_ATTACHMENTS } from '../deepseek/attachments';
import { classifyEndpoint } from './endpoint-classifier';

/**
 * The `image_url` part is the one file form these endpoints share. Most of them
 * also serve text-only models, so a model must be known to take images.
 */
export const COMPATIBLE_ATTACHMENTS: AttachmentRoute = {
  kinds: ['image'],
  // Also OpenRouter's list: https://openrouter.ai/docs/guides/overview/multimodal/image-understanding
  imageTypes: OPENAI_IMAGE_TYPES,
  knownModelsOnly: true,
};

/** What the endpoint behind a connector takes. // Usage: getCompatibleAttachmentRoute(config.baseUrl) */
export function getCompatibleAttachmentRoute(baseUrl: string): AttachmentRoute {
  return classifyEndpoint(baseUrl) === 'deepseek' ? DEEPSEEK_ATTACHMENTS : COMPATIBLE_ATTACHMENTS;
}

/** A listed model with the fields some vendors add to OpenAI's shape. */
interface ListedCompatibleModel {
  readonly id: string;
  /** OpenRouter: https://openrouter.ai/docs/guides/overview/models */
  readonly architecture?: { readonly input_modalities?: unknown } | null;
  /** Mistral: https://docs.mistral.ai/api/endpoint/models */
  readonly capabilities?: { readonly vision?: unknown } | null;
}

/**
 * Whether a listed model takes images, or undefined when its endpoint does not say.
 *
 * // Usage: readImageInput({ id: 'x', architecture: { input_modalities: ['text', 'image'] } }, url) // true
 */
export function readImageInput(model: ListedCompatibleModel, baseUrl: string): boolean | undefined {
  if (classifyEndpoint(baseUrl) === 'deepseek') return acceptsDeepSeekImages(model.id);
  const modalities = model.architecture?.input_modalities;
  if (Array.isArray(modalities)) return modalities.includes('image');
  const vision = model.capabilities?.vision;
  return typeof vision === 'boolean' ? vision : undefined;
}
