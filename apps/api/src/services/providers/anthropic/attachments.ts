/**
 * Files a Claude model takes, as content blocks of the user message.
 */

import type Anthropic from '@anthropic-ai/sdk';

import {
  appendAttachmentNotes,
  type AttachmentRoute,
  attachmentToBase64,
  selectAttachments,
  type SelectedAttachments,
} from '../core/attachment-content';
import type { AgentTurnRequest } from '../types';
import { getAnthropicContextLimit } from './context-limit';

/**
 * Limits of the Messages API: https://platform.claude.com/docs/en/build-with-claude/vision
 * and https://platform.claude.com/docs/en/build-with-claude/pdf-support. A message holds at
 * most 20 attachments, so the count and side limits for more images never apply.
 */
function getAnthropicAttachmentRoute(modelId: string): AttachmentRoute {
  const contextLimit = getAnthropicContextLimit(modelId);
  return {
    kinds: ['image', 'pdf', 'text'],
    imageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
    limits: {
      imageBase64Bytes: 10_000_000,
      imageSidePixels: () => 8000,
      pdfPages: contextLimit < 1_000_000 ? 100 : 600,
      // About four bytes a token: text above this cannot fit, whatever else is sent.
      textBytes: contextLimit * 4,
      // The request may hold 128 MB; the rest is for the conversation.
      totalBase64Bytes: 100_000_000,
    },
  };
}

type AnthropicUserContent = Anthropic.MessageParam['content'];

/**
 * The prompt with its files, which Anthropic asks to place before the text.
 * A plain string when there is no file to send.
 *
 * // Usage: { role: 'user', content: buildAnthropicUserContent(req) }
 */
export function buildAnthropicUserContent(
  req: Pick<AgentTurnRequest, 'modelName' | 'prompt' | 'attachments' | 'modelCapabilities'>
): AnthropicUserContent {
  const { sent, notes } = selectAttachments(
    req.attachments,
    req.modelCapabilities,
    getAnthropicAttachmentRoute(req.modelName)
  );
  const text = appendAttachmentNotes(req.prompt ?? '', notes);
  if (sent.length === 0) return text;
  // The API rejects a blank text block.
  return [...sent.map(toContentBlock), ...(text.trim() ? [{ type: 'text' as const, text }] : [])];
}

function toContentBlock({
  attachment,
  kind,
}: SelectedAttachments['sent'][number]): Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam {
  if (kind === 'image') {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: attachment.mimeType as Anthropic.Base64ImageSource['media_type'],
        data: attachmentToBase64(attachment),
      },
    };
  }
  return {
    type: 'document',
    // The API takes titles of 1 to 500 characters.
    title: attachment.originalName.slice(0, 500),
    source:
      kind === 'pdf'
        ? { type: 'base64', media_type: 'application/pdf', data: attachmentToBase64(attachment) }
        : {
            type: 'text',
            // The one type the API takes for text: CSV, Markdown and JSON go as this too.
            media_type: 'text/plain',
            data: new TextDecoder().decode(attachment.bytes),
          },
  };
}
