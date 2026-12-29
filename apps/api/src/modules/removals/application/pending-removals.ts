/**
 * The files that only deleted rows name, plus keychain entries that could not be
 * reached and, with the last account, the copies of the whole database. The
 * transaction that deletes the rows writes the names to `pending_removals`, and they
 * are removed after it commits, so a crash in between loses none. What cannot be
 * removed stays there for the next deletion or start.
 */

import { rm } from 'node:fs/promises';

import type { Kysely } from 'kysely';
import { type Static, Type } from 'typebox';
import Value from 'typebox/value';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { getInstallLogPath } from '../../../lib/mango-paths';
import { bunSecretStore } from '../../../services/secret-store/store';
import { releaseAttachmentFiles } from '../../attachments/application/attachment-storage';
import { releaseCheckpointBlobs } from '../../file-checkpoints/infrastructure/checkpoint-repository';
import { releaseGeneratedImageFiles } from '../../generated-images/application/reclaim-generated-images';
import { releaseToolImages } from '../../tool-identity/infrastructure/tool-image-storage';

const logger = createDiagnosticLogger('pending-removals');

/** A kind of name left out of a stored row is empty. */
const Names = Type.Array(Type.String(), { default: [] });

const LeftoversSchema = Type.Object({
  attachments: Names,
  generatedImages: Names,
  checkpointBlobs: Names,
  toolImages: Names,
  installRuns: Names,
  /** Names in the keychain service `mangostudio`. */
  keychainEntries: Names,
  /** Paths of the database copies that nobody but the deleted account needs. */
  databaseCopies: Names,
});
export type Leftovers = Static<typeof LeftoversSchema>;

/**
 * Notes what to remove once the rows that name it are gone. Call it in the
 * transaction that deletes them, then {@link finishPendingRemovals} after it commits.
 *
 * @example
 * await recordRemoval(trx, { attachments: await listChatAttachmentPaths(trx, chatId) });
 */
export async function recordRemoval(
  trx: Kysely<Database>,
  leftovers: Partial<Leftovers>,
  id: string = crypto.randomUUID()
): Promise<void> {
  if (Object.values(leftovers).every((names) => names.length === 0)) return;
  await trx
    .insertInto('pending_removals')
    .values({ id, createdAt: Date.now(), leftoversJson: JSON.stringify(leftovers) })
    .execute();
}

/** Removes what it can and returns the rest. Checkpoints and images others use stay. */
async function removeLeftovers(db: Kysely<Database>, leftovers: Leftovers): Promise<Leftovers> {
  const attachments = await releaseAttachmentFiles(leftovers.attachments);
  const toolImages = await releaseToolImages(leftovers.toolImages);
  const generatedImages = await releaseGeneratedImageFiles(db, new Set(leftovers.generatedImages));
  const checkpointBlobs = await releaseCheckpointBlobs(db, leftovers.checkpointBlobs);
  const installRuns = await keepFailed(leftovers.installRuns, (runId) =>
    rm(getInstallLogPath(runId), { force: true })
  );
  const keychainEntries = await keepFailed(leftovers.keychainEntries, (name) =>
    bunSecretStore.deleteSecret({ service: 'mangostudio', name })
  );
  const databaseCopies = await keepFailed(leftovers.databaseCopies, (path) =>
    rm(path, { force: true })
  );
  return {
    attachments,
    toolImages,
    generatedImages,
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
 * Removes what every recorded removal still names. What cannot be removed is logged
 * by kind and kept for the next call: the next deletion, or the next start of the
 * hub. Never rejects, because the deletion that asked has already committed.
 *
 * @example
 * void finishPendingRemovals(getDb());
 */
export async function finishPendingRemovals(db: Kysely<Database>): Promise<void> {
  try {
    const pending = await db
      .selectFrom('pending_removals')
      .select(['id', 'leftoversJson'])
      .execute();
    for (const removal of pending) await finishRemoval(db, removal);
  } catch (error) {
    logger.warn('finish_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function finishRemoval(
  db: Kysely<Database>,
  { id, leftoversJson }: { id: string; leftoversJson: string }
): Promise<void> {
  try {
    // Parse alone does not fill in a kind the row left out.
    const stored: unknown = JSON.parse(leftoversJson);
    const leftovers = Value.Parse(LeftoversSchema, Value.Default(LeftoversSchema, stored));
    const rest = await removeLeftovers(db, leftovers);
    const kinds = Object.entries(rest).filter(([, names]) => names.length > 0);
    if (kinds.length === 0) {
      await db.deleteFrom('pending_removals').where('id', '=', id).execute();
      return;
    }
    await db
      .updateTable('pending_removals')
      .set({ leftoversJson: JSON.stringify(rest) })
      .where('id', '=', id)
      .execute();
    const counts = Object.fromEntries(kinds.map(([kind, names]) => [kind, names.length]));
    logger.warn('not_removed_yet', { removalId: id, ...counts });
  } catch (error) {
    logger.warn('finish_failed', {
      removalId: id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
