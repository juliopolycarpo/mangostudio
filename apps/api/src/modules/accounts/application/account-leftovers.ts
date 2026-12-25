/**
 * What only the rows of one account name: its files, and keychain entries that could
 * not be reached. With the last account also the copies of the whole database. The transaction that deletes the rows writes the names to
 * `account_deletions`, and they are removed after it commits, so a crash in between
 * loses none.
 */

import { rm } from 'node:fs/promises';

import type { Kysely } from 'kysely';
import { type Static, Type } from 'typebox';
import Value from 'typebox/value';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { getInstallLogPath } from '../../../lib/mango-paths';
import { bunSecretStore, type SecretStore } from '../../../services/secret-store/store';
import { releaseAttachmentFiles } from '../../attachments/application/attachment-storage';
import { releaseCheckpointBlobs } from '../../file-checkpoints/infrastructure/checkpoint-repository';
import { releaseGeneratedImageFiles } from '../../generated-images/application/reclaim-generated-images';
import { listReferencedGeneratedImageFilenames } from '../../generated-images/infrastructure/generated-image-references';
import { releaseToolImages } from '../../tool-identity/infrastructure/tool-image-storage';

const logger = createDiagnosticLogger('account-leftovers');

const AccountLeftoversSchema = Type.Object({
  attachments: Type.Array(Type.String()),
  generatedImages: Type.Array(Type.String()),
  checkpointBlobs: Type.Array(Type.String()),
  toolImages: Type.Array(Type.String()),
  installRuns: Type.Array(Type.String()),
  /** Names in the keychain service `mangostudio`. */
  keychainEntries: Type.Array(Type.String()),
  /** Paths of the database copies that nobody but the deleted account needs. */
  databaseCopies: Type.Array(Type.String(), { default: [] }),
});
export type AccountLeftovers = Static<typeof AccountLeftoversSchema>;

/** Names every file of the account. Call it in the transaction that deletes the rows. */
export async function listAccountFiles(
  db: Kysely<Database>,
  userId: string
): Promise<Omit<AccountLeftovers, 'keychainEntries' | 'databaseCopies'>> {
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

/** Removes what it can and returns the rest. Checkpoints and images others use stay. */
async function removeLeftovers(
  db: Kysely<Database>,
  leftovers: AccountLeftovers,
  keychain: SecretStore
): Promise<AccountLeftovers> {
  const attachments = await releaseAttachmentFiles(leftovers.attachments);
  const toolImages = await releaseToolImages(leftovers.toolImages);
  // The daily sweep of unreferenced images retries the ones this could not remove.
  await releaseGeneratedImageFiles(db, new Set(leftovers.generatedImages));
  const checkpointBlobs = await keepFailed(leftovers.checkpointBlobs, (blobKey) =>
    releaseCheckpointBlobs(db, [blobKey])
  );
  const installRuns = await keepFailed(leftovers.installRuns, (runId) =>
    rm(getInstallLogPath(runId), { force: true })
  );
  const keychainEntries = await keepFailed(leftovers.keychainEntries, (name) =>
    keychain.deleteSecret({ service: 'mangostudio', name })
  );
  const databaseCopies = await keepFailed(leftovers.databaseCopies, (path) =>
    rm(path, { force: true })
  );
  return {
    attachments,
    toolImages,
    generatedImages: [],
    checkpointBlobs,
    installRuns,
    keychainEntries,
    databaseCopies,
  };
}

async function keepFailed(
  names: readonly string[],
  remove: (name: string) => Promise<unknown>
): Promise<string[]> {
  const failed: string[] = [];
  for (const name of names) {
    try {
      await remove(name);
    } catch {
      failed.push(name);
    }
  }
  return failed;
}

/**
 * Removes what is left of every deleted account. What cannot be removed is logged by
 * kind and kept for the next call, which the hub makes when it starts.
 *
 * @example
 * void finishAccountDeletions(getDb());
 */
export async function finishAccountDeletions(
  db: Kysely<Database>,
  keychain: SecretStore = bunSecretStore
): Promise<void> {
  const unfinished = await db
    .selectFrom('account_deletions')
    .select(['id', 'leftoversJson'])
    .where('leftoversJson', 'is not', null)
    .execute();
  for (const { id, leftoversJson } of unfinished) {
    try {
      const leftovers = Value.Parse(AccountLeftoversSchema, JSON.parse(leftoversJson ?? ''));
      const rest = await removeLeftovers(db, leftovers, keychain);
      const kinds = Object.entries(rest).filter(([, names]) => names.length > 0);
      await db
        .updateTable('account_deletions')
        .set({ leftoversJson: kinds.length > 0 ? JSON.stringify(rest) : null })
        .where('id', '=', id)
        .execute();
      if (kinds.length > 0) {
        const counts = Object.fromEntries(kinds.map(([kind, names]) => [kind, names.length]));
        logger.warn('not_removed_yet', { deletionId: id, ...counts });
      }
    } catch (error) {
      logger.error('finish_failed', {
        deletionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
