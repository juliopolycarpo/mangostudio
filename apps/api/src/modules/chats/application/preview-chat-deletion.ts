import type { ChatDeletionPreview } from '@mangostudio/shared/chat';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { countChatGalleryImages } from '../../generated-images/infrastructure/generated-image-repository';
import { ChatNotFoundError } from '../domain/chat-ownership';
import { verifyChatOwnership } from '../infrastructure/chat-repository';

/**
 * What deleting a chat takes with it beyond its messages, for the question asked
 * before the delete. A chat of another account answers like a missing one.
 *
 * @example
 * const { imageCount } = await previewChatDeletionUseCase({ chatId, userId }, db);
 */
export async function previewChatDeletionUseCase(
  input: { chatId: string; userId: string },
  db: Kysely<Database>
): Promise<ChatDeletionPreview> {
  if (!(await verifyChatOwnership(input.chatId, input.userId, db))) {
    throw new ChatNotFoundError(input.chatId);
  }
  return { imageCount: await countChatGalleryImages(input.chatId, db) };
}
