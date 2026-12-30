/** A chat with one of each kind of file a chat deletion has to remove. */

import { getDb } from '../../src/db/database';
import { getConfig } from '../../src/lib/config';
import {
  buildAttachmentStoragePath,
  writeAttachmentFile,
} from '../../src/modules/attachments/application/attachment-storage';
import { insertChatAttachment } from '../../src/modules/attachments/infrastructure/attachment-repository';
import { storeCheckpointBlob } from '../../src/modules/file-checkpoints/infrastructure/checkpoint-blob-store';
import { insertCheckpointRow } from '../../src/modules/file-checkpoints/infrastructure/checkpoint-repository';
import { saveGeneratedImage } from '../../src/services/generated-images/generated-image-storage';
import { insertTestChat, insertTestMessage } from './factories';

export interface ChatFiles {
  readonly chatId: string;
  readonly attachment: string;
  readonly image: string;
  readonly checkpointBlob: string;
}

/**
 * Writes the files through the production writers. Chats given the same
 * `blobContent` share one checkpoint blob.
 *
 * @example
 * const { chatId, attachment } = await createChatWithFiles(user.id);
 */
export async function createChatWithFiles(
  userId: string,
  blobContent: string = crypto.randomUUID()
): Promise<ChatFiles> {
  const db = getDb();
  const chat = await insertTestChat(userId);

  const attachmentId = crypto.randomUUID();
  const createdAt = Date.now();
  const stored = buildAttachmentStoragePath({
    chatId: chat.id,
    chatTitle: 'Notes',
    attachmentId,
    originalName: 'notes.txt',
    extension: 'txt',
    uploadedAt: createdAt,
  });
  await writeAttachmentFile(stored.absolutePath, new TextEncoder().encode('notes'));
  await insertChatAttachment(
    {
      id: attachmentId,
      userId,
      chatId: chat.id,
      originalName: 'notes.txt',
      storedName: stored.storedName,
      relativePath: stored.relativePath,
      url: stored.url,
      mimeType: 'text/plain',
      sizeBytes: 5,
      kind: 'text',
      createdAt,
    },
    db
  );

  const imageUrl = await saveGeneratedImage({
    data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    mimeType: 'image/png',
  });
  const messageId = crypto.randomUUID();
  await insertTestMessage(chat.id, { id: messageId, text: `![](${imageUrl})` });

  const blobKey = await storeCheckpointBlob(new TextEncoder().encode(blobContent));
  await insertCheckpointRow(db, {
    chatId: chat.id,
    messageId,
    environmentId: 'local',
    path: '/work/notes.txt',
    op: 'edit',
    beforeHash: blobKey,
    afterHash: blobKey,
    movedTo: null,
    blobKey,
  });

  return {
    chatId: chat.id,
    attachment: stored.absolutePath,
    image: `${getConfig().images.dir}/${imageUrl.replace('/images/', '')}`,
    checkpointBlob: `${getConfig().checkpoints.dir}/${blobKey.slice(0, 2)}/${blobKey}`,
  };
}
