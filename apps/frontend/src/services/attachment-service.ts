/**
 * Chat-scoped file uploads, for the files the composer is given: chosen, pasted
 * or dropped.
 *
 * The route validates by magic bytes and rejects anything outside the image /
 * text / PDF set, so no type is pre-filtered here — a client-side allowlist
 * would only disagree with the server's and produce two different refusal
 * messages for one file. Size is different: the composer refuses a file by the
 * same shared limit before it uploads it (`useComposerAttachments`).
 */

import type { ChatAttachment } from '@mangostudio/shared/chat';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export async function uploadChatAttachment(chatId: string, file: File): Promise<ChatAttachment> {
  const { attachment } = await unwrapApi(client.api.upload.chat.post({ chatId, file }));
  return attachment;
}
