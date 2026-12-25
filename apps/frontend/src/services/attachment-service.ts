/**
 * Chat-scoped file uploads, for the files the composer is given: chosen, pasted
 * or dropped.
 *
 * The route validates by magic bytes and rejects anything outside the image /
 * text / PDF set, so nothing is pre-filtered here beyond what the browser
 * already handed over — a client-side allowlist would only disagree with the
 * server's and produce two different refusal messages for one file.
 */

import type { ChatAttachment } from '@mangostudio/shared/chat';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export async function uploadChatAttachment(chatId: string, file: File): Promise<ChatAttachment> {
  const { attachment } = await unwrapApi(client.api.upload.chat.post({ chatId, file }));
  return attachment;
}
