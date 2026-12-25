/**
 * OpenAI-format message builders.
 * Converts internal request shapes into OpenAI Chat Completions and Responses API inputs.
 */

import type OpenAI from 'openai';

import {
  appendAttachmentNotes,
  type AttachmentRoute,
  attachmentToDataUrl,
  OPENAI_IMAGE_TYPES,
  selectAttachments,
} from '../core/attachment-content';
import { getOpenAIAttachmentLimits } from './attachments';

export { buildResponsesUserMessage as buildOpenAIResponsesUserMessage } from '../core/responses-protocol/request-builder';

import type { AgentTurnRequest, TextGenerationRequest } from '../types';

/** Files of a Chat Completions request to OpenAI itself. */
function getOpenAIChatAttachments(modelId: string): AttachmentRoute {
  return {
    kinds: ['image'],
    imageTypes: OPENAI_IMAGE_TYPES,
    limits: getOpenAIAttachmentLimits(modelId),
  };
}

/**
 * Builds a Chat Completions messages array from a TextGenerationRequest.
 * Prepends system prompt when present; maps history + prompt.
 */
export function buildChatMessages(
  req: TextGenerationRequest,
  route: AttachmentRoute = getOpenAIChatAttachments(req.modelName)
): OpenAI.ChatCompletionMessageParam[] {
  return [
    ...(req.systemPrompt?.trim() ? [{ role: 'system' as const, content: req.systemPrompt }] : []),
    ...req.history.map((msg): OpenAI.ChatCompletionMessageParam => ({
      role: msg.role === 'ai' ? 'assistant' : 'user',
      content: msg.text,
    })),
    buildChatUserMessage(req, route),
  ];
}

/**
 * The user message of a Chat Completions request, with the images the route takes.
 *
 * Without an image the content stays a string: servers for text models can
 * reject the array form.
 *
 * // Usage: buildChatUserMessage(req, DEEPSEEK_ATTACHMENTS);
 */
export function buildChatUserMessage(
  req: Pick<AgentTurnRequest, 'prompt' | 'attachments' | 'modelCapabilities'>,
  route: AttachmentRoute
): OpenAI.ChatCompletionUserMessageParam {
  const { sent, notes } = selectAttachments(req.attachments, req.modelCapabilities, route);
  const text = appendAttachmentNotes(req.prompt ?? '', notes);
  if (sent.length === 0) return { role: 'user', content: text };

  return {
    role: 'user',
    content: [
      ...(text.trim() ? [{ type: 'text' as const, text }] : []),
      ...sent.map(({ attachment }) => ({
        type: 'image_url' as const,
        image_url: { url: attachmentToDataUrl(attachment) },
      })),
    ],
  };
}
