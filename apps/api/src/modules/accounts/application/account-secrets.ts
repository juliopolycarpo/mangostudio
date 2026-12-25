/**
 * Removes the keys an account stored: in the keychain, in config.toml and in `.env`.
 * Runs before the account's rows go: they name the keys, and the hub can offer a key
 * in config.toml that has no row to every account.
 */

import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { mcpEnvSecrets, mcpHeaderSecrets } from '../../../services/mcp/mcp-secret-bundle';
import { runtimeTokenDescriptor } from '../../../services/runtime-client/runtime-token-secrets';
import {
  bunSecretStore,
  type SecretDescriptor,
  type SecretStore,
} from '../../../services/secret-store/store';
import { removeConnector } from '../../connectors/application/remove-connector';
import { getChatGptTokenService } from '../../connectors/infrastructure/chatgpt/token-service';
import { connectorSecretDescriptor } from '../../connectors/infrastructure/secret-persistence';

const logger = createDiagnosticLogger('account-secrets');

/** A stored key is still there, so the account was not deleted. */
export class AccountKeyNotRemovedError extends Error {
  constructor(what: string, cause: unknown) {
    super(`The key of ${what} could not be removed, so the account was not deleted.`, { cause });
    this.name = 'AccountKeyNotRemovedError';
  }
}

/** The ChatGPT accounts behind the connectors, whose stored usage history names them. */
async function chatGptAccountIds(connectorIds: readonly string[]): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const connectorId of connectorIds) {
    ids.add((await getChatGptTokenService().readBundle(connectorId)).accountId);
  }
  return ids;
}

async function deleteUsageHistory(db: Kysely<Database>, userId: string): Promise<void> {
  const connectors = await db
    .selectFrom('secret_metadata')
    .select(['id', 'userId'])
    .where('provider', '=', 'chatgpt')
    .execute();
  const idsOf = (own: boolean) =>
    connectors.filter((connector) => (connector.userId === userId) === own).map(({ id }) => id);
  if (idsOf(true).length === 0) return;
  let accountIds: string[];
  try {
    const usedByOthers = await chatGptAccountIds(idsOf(false));
    accountIds = [...(await chatGptAccountIds(idsOf(true)))].filter((id) => !usedByOthers.has(id));
  } catch (error) {
    // A connector that cannot be read may be on the same ChatGPT account, so its
    // history stays. It holds percentages, and expires by itself.
    logger.warn('usage_history_kept', { userId, error: String(error) });
    return;
  }
  if (accountIds.length === 0) return;
  await db.deleteFrom('connector_usage_samples').where('accountId', 'in', accountIds).execute();
}

/**
 * Removes every stored key of the account, with its connectors. Throws
 * `AccountKeyNotRemovedError` at the first that cannot be removed; calling it again
 * goes on with the ones that are left. Keys shared by the whole hub stay.
 *
 * Without a keychain that answers, a connector kept in it proves that a key is there, so
 * it throws too. The row of an MCP server or an environment does not say whether it has
 * one. A hub that never had a keychain can have such rows as well as one whose keychain is
 * locked, so those names are returned, to be removed when the keychain answers.
 *
 * @returns the names of keychain entries that may still exist
 * @example
 * const keychainEntries = await removeAccountSecrets(getDb(), userId);
 */
export async function removeAccountSecrets(
  db: Kysely<Database>,
  userId: string,
  store: SecretStore = bunSecretStore
): Promise<string[]> {
  // The use cases below ignore a keychain that refuses, since they can be repeated.
  // Here the row that names the secret goes, so it has to be gone for certain.
  const keychain = await store.isAvailable();
  const forget = async (what: string, descriptor: SecretDescriptor): Promise<void> => {
    try {
      if (!keychain) throw new Error('the keychain does not answer');
      await store.deleteSecret(descriptor);
    } catch (error) {
      throw new AccountKeyNotRemovedError(what, error);
    }
  };

  await deleteUsageHistory(db, userId);

  const connectors = await db
    .selectFrom('secret_metadata')
    .select(['id', 'name', 'provider', 'source'])
    .where('userId', '=', userId)
    .execute();
  for (const { id, name, provider, source } of connectors) {
    const what = `connector "${name}"`;
    if (source === 'bun-secrets') await forget(what, connectorSecretDescriptor(provider, id));
    try {
      await removeConnector(userId, id);
    } catch (error) {
      throw new AccountKeyNotRemovedError(what, error);
    }
  }

  const servers = await db
    .selectFrom('mcp_servers')
    .select(['id', 'name'])
    .where('userId', '=', userId)
    .execute();
  const unreachable: string[] = [];
  for (const { id, name } of servers) {
    for (const descriptor of [
      ...mcpHeaderSecrets.descriptors(id),
      ...mcpEnvSecrets.descriptors(id),
    ]) {
      if (keychain) await forget(`MCP server "${name}"`, descriptor);
      else unreachable.push(descriptor.name);
    }
  }

  const environments = await db
    .selectFrom('environments')
    .select(['id', 'name'])
    .where('userId', '=', userId)
    .execute();
  for (const { id, name } of environments) {
    const descriptor = runtimeTokenDescriptor(userId, id);
    if (keychain) await forget(`environment "${name}"`, descriptor);
    else unreachable.push(descriptor.name);
  }
  return unreachable;
}
