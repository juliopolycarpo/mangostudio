import type { ChatAttachment } from '@mangostudio/shared/chat';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { generateId } from '../../../utils/id';
import { insertChatAttachment } from '../infrastructure/attachment-repository';
import {
  buildAttachmentStoragePath,
  releaseAttachmentFiles,
  writeAttachmentFile,
} from './attachment-storage';

export interface ChatAttachmentFile {
  data: ArrayBuffer | Uint8Array;
  mimeType: string;
  originalName: string;
  extension: string;
  kind: ChatAttachment['kind'];
}

export interface ChatAttachmentScope {
  db: Kysely<Database>;
  userId: string;
  chatId: string;
  chatTitle: string;
}

/**
 * Writes a file to attachment storage and records its row for the chat. When
 * the row cannot be written, the file and the directories made for it go again:
 * a chat deleted meanwhile saw no row for this file, so nothing else ever would.
 *
 * @example
 * const attachment = await storeChatAttachment(
 *   { data, mimeType: 'application/pdf', originalName: 'doc.pdf', extension: 'pdf', kind: 'pdf' },
 *   { db, userId, chatId: chat.id, chatTitle: chat.title }
 * );
 */
export async function storeChatAttachment(
  file: ChatAttachmentFile,
  scope: ChatAttachmentScope
): Promise<ChatAttachment> {
  const id = generateId();
  const createdAt = Date.now();
  const { absolutePath, ...stored } = buildAttachmentStoragePath({
    chatId: scope.chatId,
    chatTitle: scope.chatTitle,
    attachmentId: id,
    originalName: file.originalName,
    extension: file.extension,
    uploadedAt: createdAt,
  });
  await writeAttachmentFile(absolutePath, file.data);
  try {
    return await insertChatAttachment(
      {
        id,
        userId: scope.userId,
        chatId: scope.chatId,
        originalName: file.originalName,
        ...stored,
        mimeType: file.mimeType,
        sizeBytes: file.data.byteLength,
        kind: file.kind,
        createdAt,
      },
      scope.db
    );
  } catch (error) {
    await releaseAttachmentFiles([stored.relativePath]);
    throw error;
  }
}
