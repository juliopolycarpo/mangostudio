import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { listReferencedGeneratedImageFilenames } from '../../generated-images/infrastructure/generated-image-references';
import type { Leftovers } from '../../removals/application/pending-removals';

/** Names every file of the account. Call it in the transaction that deletes the rows. */
export async function listAccountFiles(
  db: Kysely<Database>,
  userId: string
): Promise<Omit<Leftovers, 'keychainEntries' | 'databaseCopies'>> {
  const attachments = await db
    .selectFrom('chat_attachments')
    .select('relativePath')
    .where('userId', '=', userId)
    .execute();
  const blobs = await db
    .selectFrom('file_checkpoints')
    .innerJoin('chats', 'chats.id', 'file_checkpoints.chatId')
    .select('blobKey')
    .distinct()
    .where('chats.userId', '=', userId)
    .execute();
  const toolImages = await db
    .selectFrom('user_tool_identities')
    .select('imagePath')
    .where('userId', '=', userId)
    .execute();
  const installRuns = await db
    .selectFrom('environment_install_runs')
    .select('id')
    .where('userId', '=', userId)
    .execute();
  return {
    attachments: attachments.map(({ relativePath }) => relativePath),
    generatedImages: [...(await listReferencedGeneratedImageFilenames(db, { userId }))],
    checkpointBlobs: blobs.flatMap(({ blobKey }) => blobKey ?? []),
    toolImages: toolImages.flatMap(({ imagePath }) => imagePath ?? []),
    installRuns: installRuns.map(({ id }) => id),
  };
}
