/**
 * Deletes an account with everything it owns on this hub: running work, stored keys,
 * rows and files. Never touches what is not the hub's: repositories, worktrees,
 * library files, and the runtimes installed on other machines.
 *
 * Every step before the last transaction can run again, and the account can still
 * sign in until then. So after a failure or a crash the deletion is repeated from
 * the start; after the transaction the hub finishes the files by itself.
 */

import type { AccountDeletionPreview } from '@mangostudio/shared/auth';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { verifyPassword } from 'better-auth/crypto';
import type { Kysely } from 'kysely';

import { isSignUpOpenWithoutAccounts, sessionConnections } from '../../../auth';
import { hasAnyAccount, listAccounts } from '../../../db/accounts';
import { runDurably } from '../../../db/durability';
import { eraseDeletedText, requestTextErasure } from '../../../db/erase-deleted-text';
import { listDatabaseCopies } from '../../../db/pre-migration-copy';
import { SYSTEM_OWNER_USER_ID } from '../../../db/system-owner';
import type { Database } from '../../../db/types';
import { accountWorkEnds, closeAccount, hasAccountWork } from '../../../lib/account-gate';
import { getConfig } from '../../../lib/config';
import { createDiagnosticLogger } from '../../../lib/logger';
import { apiKeyConnections } from '../../../plugins/api-key-connections';
import { invalidateUnifiedCatalog } from '../../../services/providers/catalog';
import { forgetAccountObservability } from '../../../services/providers/core/provider-observability';
import { deleteRowsWithoutCascade } from '../infrastructure/owned-rows';
import {
  type AccountLeftovers,
  finishAccountDeletions,
  listAccountFiles,
} from './account-leftovers';
import { stopAccountWork } from './account-live-work';
import { removeAccountSecrets } from './account-secrets';
import { deleteAccountSessions, type SessionOwner } from './account-sessions';

const logger = createDiagnosticLogger('delete-account');

/** `busy`: another deletion runs, or a request did not finish. The account still exists. */
export type DeleteAccountResult = 'deleted' | 'wrong-password' | 'busy';

export interface DeleteAccountDeps {
  readonly stopWork: typeof stopAccountWork;
  readonly removeSecrets: typeof removeAccountSecrets;
  readonly finishLeftovers: typeof finishAccountDeletions;
  readonly eraseText: typeof eraseDeletedText;
  /** How long to wait for requests that were being handled when the deletion began. */
  readonly workLimitMs: number;
}

export interface DeleteAccountInput {
  readonly password: string;
  /** The request that asks, which must not wait for itself. */
  readonly request?: Request;
}

/** Long enough for a connector or a machine that is being checked over the network. */
const WORK_LIMIT_MS = 20_000;

/** What the person should know before deleting the account. */
export async function previewAccountDeletion(
  db: Kysely<Database>,
  userId: string,
  headers: Headers
): Promise<AccountDeletionPreview> {
  const machines = await db
    .selectFrom('environments')
    .select('name')
    .where('userId', '=', userId)
    .where('id', '!=', LOCAL_ENVIRONMENT_ID)
    .orderBy('name')
    .execute();
  const others = (await listAccounts(db)).some(({ id }) => id !== userId);
  const copies = await listDatabaseCopies(getConfig().database.path);
  return {
    machines: machines.map(({ name }) => name),
    signUpAfter: others ? 'unchanged' : isSignUpOpenWithoutAccounts(headers) ? 'open' : 'closed',
    databaseCopies: copies.length === 0 ? 'none' : others ? 'kept' : 'deleted',
  };
}

async function isPasswordOf(
  db: Kysely<Database>,
  userId: string,
  password: string
): Promise<boolean> {
  const account = await db
    .selectFrom('account')
    .select('password')
    .where('userId', '=', userId)
    .where('password', 'is not', null)
    .executeTakeFirst();
  return !!account?.password && (await verifyPassword({ hash: account.password, password }));
}

/** The point of no return: every row at once, with the names of what to remove after them. */
async function deleteRows(
  db: Kysely<Database>,
  userId: string,
  keychainEntries: string[]
): Promise<string[]> {
  return await runDurably(db, 'account_delete', (conn) =>
    conn.transaction().execute(async (trx) => {
      const files = await listAccountFiles(trx, userId);
      const sessions = await trx
        .deleteFrom('session')
        .where('userId', '=', userId)
        .returning('id')
        .execute();
      await deleteRowsWithoutCascade(trx, userId);
      await trx.deleteFrom('user').where('id', '=', userId).execute();
      await requestTextErasure(trx);
      // They hold everything of the account. While others exist they stay: they are the only
      // way back to the version before an update.
      const databaseCopies = (await hasAnyAccount(trx))
        ? []
        : await listDatabaseCopies(getConfig().database.path);
      await trx
        .insertInto('account_deletions')
        .values({
          id: crypto.randomUUID(),
          deletedAt: Date.now(),
          leftoversJson: JSON.stringify({
            ...files,
            keychainEntries,
            databaseCopies,
          } satisfies AccountLeftovers),
        })
        .execute();
      return sessions.map(({ id }) => id);
    })
  );
}

/**
 * Checks the password and deletes the account. Throws `AccountKeyNotRemovedError`
 * when a stored key cannot be removed; the account then still exists.
 *
 * The account is closed first (`lib/account-gate.ts`): nothing new starts for it, and
 * requests that were being handled finish before its keys and rows are read. So a
 * connector, an upload or a machine that was being added is there to be deleted.
 *
 * @example
 * const result = await deleteAccount(getDb(), { userId, sessionId }, { password, request });
 */
export async function deleteAccount(
  db: Kysely<Database>,
  owner: SessionOwner,
  { password, request }: DeleteAccountInput,
  {
    stopWork = stopAccountWork,
    removeSecrets = removeAccountSecrets,
    finishLeftovers = finishAccountDeletions,
    eraseText = eraseDeletedText,
    workLimitMs = WORK_LIMIT_MS,
  }: Partial<DeleteAccountDeps> = {}
): Promise<DeleteAccountResult> {
  const { userId } = owner;
  if (userId === SYSTEM_OWNER_USER_ID) return 'wrong-password';
  if (!(await isPasswordOf(db, userId, password))) return 'wrong-password';
  const reopen = closeAccount(userId);
  if (!reopen) return 'busy';

  let deleted = false;
  try {
    // Everyone but the browser that asked, which has to learn how it ended.
    for (const id of await deleteAccountSessions(db, owner, 'others')) sessionConnections.end(id);
    const apiKeys = await runDurably(db, 'account_delete_api_keys', (conn) =>
      conn.deleteFrom('apikey').where('referenceId', '=', userId).returning('id').execute()
    );
    for (const { id } of apiKeys) apiKeyConnections.close(id);

    const requestsRunning = hasAccountWork(userId, request);
    await stopWork(db, userId);
    if (requestsRunning) {
      if (!(await accountWorkEnds(userId, workLimitMs, request))) return 'busy';
      // They were let in before the account closed and can have started an install.
      await stopWork(db, userId);
    }

    const keychainEntries = await removeSecrets(db, userId);
    const sessionIds = await deleteRows(db, userId, keychainEntries);
    deleted = true;
    for (const id of sessionIds) sessionConnections.end(id);
    logger.info('account_deleted', { userId });

    invalidateUnifiedCatalog(userId);
    await forgetAccountObservability(userId);
    await finishLeftovers(db);
    // What was ending meanwhile can have recorded an activity.
    await deleteRowsWithoutCascade(db, userId);
    // Not awaited: a large database takes longer than a browser waits for the answer.
    void eraseText(db);
    return 'deleted';
  } finally {
    // Once deleted it stays closed: something may still hold its id.
    if (!deleted) reopen();
  }
}
