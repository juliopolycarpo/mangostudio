import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { deleteStoredGeneratedImage } from '../../../services/generated-images/generated-image-storage';
import { listReferencedGeneratedImageFilenames } from '../infrastructure/generated-image-references';

const logger = createDiagnosticLogger('generated-image-reclaim');

/**
 * File names the chat's rows point at (including its streaming checkpoint
 * deltas), to read before the chat is deleted.
 */
export async function listChatGeneratedImageFilenames(
  db: Kysely<Database>,
  chatId: string
): Promise<Set<string>> {
  return listReferencedGeneratedImageFilenames(db, { chatId });
}

/**
 * Removes the given image files unless a stored row still points at them.
 * Call it after the rows that referenced them are gone: while they exist every
 * file looks wanted.
 *
 * Only files a deleted row named are ever removed. A file that no row names may
 * belong to a newer database that somebody set aside to go back a version, so
 * nothing looks for such files and deletes them.
 *
 * @returns the names whose file could not be removed
 * @example
 * const filenames = await listChatGeneratedImageFilenames(db, chatId);
 * await deleteChat(chatId, userId, db);
 * await releaseGeneratedImageFiles(db, filenames);
 */
export async function releaseGeneratedImageFiles(
  db: Kysely<Database>,
  filenames: ReadonlySet<string>
): Promise<string[]> {
  if (filenames.size === 0) return [];

  // Keeps only these names from the scan: the rest of the database's
  // references do not matter here and are not collected.
  const stillReferenced = await listReferencedGeneratedImageFilenames(db, { among: filenames });
  const left: string[] = [];
  for (const filename of filenames) {
    if (stillReferenced.has(filename)) continue;
    try {
      await deleteStoredGeneratedImage(filename);
    } catch (error) {
      // One stuck file must not keep the rest on disk.
      logger.error('remove_failed', {
        filename,
        error: error instanceof Error ? error.message : String(error),
      });
      left.push(filename);
    }
  }
  return left;
}
