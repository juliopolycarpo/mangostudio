/**
 * SQLite-backed metadata helpers for secret status shown in Settings.
 */

import type { SecretMetadataRow, SecretSource } from '@mangostudio/shared/types';

import { getDb } from '../../db/database';
import { parseStringArray } from '../../utils/json';

/** Shape used when upserting provider metadata. */
export interface SecretMetadataInput {
  id: string;
  name: string;
  provider: string;
  configured: boolean;
  source: SecretSource;
  maskedSuffix?: string | null;
  updatedAt: number;
  lastValidatedAt?: number | null;
  lastValidationError?: string | null;
  enabledModels: string[];
  userId: string | null;
  baseUrl?: string | null;
  /** Optional OpenAI Organization ID. */
  organizationId?: string | null;
  /** Optional OpenAI Project ID. */
  projectId?: string | null;
}

/**
 * Loads all metadata records for a provider.
 *
 * Returns an empty array when the DB is not yet fully initialised (e.g. in
 * test workers that only partially mock the database module), preventing a
 * TypeError from bubbling up through syncConfigFileConnectors during stream
 * handler execution.
 *
 * @param provider - Provider identifier.
 * @param userId - User ID to filter by.
 * @returns List of stored connector metadata rows.
 */
export async function listSecretMetadata(
  provider: string,
  userId: string
): Promise<SecretMetadataRow[]> {
  try {
    const db = getDb();
    return await db
      .selectFrom('secret_metadata')
      .selectAll()
      .where('provider', '=', provider)
      .where((eb) => eb.or([eb('userId', '=', userId), eb('userId', 'is', null)]))
      .execute();
  } catch (err) {
    if (err instanceof TypeError) return [];
    throw err;
  }
}

/** Names of a provider's `config.toml` connectors, whichever user owns them. */
export async function listConfigFileSecretNames(provider: string): Promise<string[]> {
  const rows = await getDb()
    .selectFrom('secret_metadata')
    .select('name')
    .where('provider', '=', provider)
    .where('source', '=', 'config-file')
    .execute();
  return rows.map((row) => row.name);
}

/** Whether a connector with this id exists, whichever user owns it. */
export async function hasSecretMetadata(id: string): Promise<boolean> {
  const row = await getDb()
    .selectFrom('secret_metadata')
    .select('id')
    .where('id', '=', id)
    .executeTakeFirst();
  return row !== undefined;
}

/** The `config.toml` connectors that belong to one user, of every user and provider. */
export async function listOwnedConfigFileSecrets(): Promise<
  Array<Pick<SecretMetadataRow, 'id' | 'name' | 'provider'>>
> {
  return getDb()
    .selectFrom('secret_metadata')
    .select(['id', 'name', 'provider'])
    .where('source', '=', 'config-file')
    .where('userId', 'is not', null)
    .execute();
}

/** Every connector whose key is stored in the `.env` file, whichever user owns it. */
export async function listEnvironmentSecrets(): Promise<
  Array<Pick<SecretMetadataRow, 'id' | 'name' | 'provider' | 'maskedSuffix'>>
> {
  return getDb()
    .selectFrom('secret_metadata')
    .select(['id', 'name', 'provider', 'maskedSuffix'])
    .where('source', '=', 'environment')
    .execute();
}

/**
 * Loads all metadata records across all providers for a user.
 */
// Migrated from ESLint
export async function listAllSecretMetadata(userId: string): Promise<SecretMetadataRow[]> {
  const db = getDb();
  return db
    .selectFrom('secret_metadata')
    .selectAll()
    .where((eb) => eb.or([eb('userId', '=', userId), eb('userId', 'is', null)]))
    .execute();
}

/**
 * Loads metadata for a specific connector ID.
 *
 * @param id - Connector unique identifier.
 * @param userId - User ID.
 * @returns The stored metadata row or null.
 */
export async function getSecretMetadataById(
  id: string,
  userId: string
): Promise<SecretMetadataRow | null> {
  const db = getDb();
  const row = await db
    .selectFrom('secret_metadata')
    .selectAll()
    .where('id', '=', id)
    .where((eb) => eb.or([eb('userId', '=', userId), eb('userId', 'is', null)]))
    .executeTakeFirst();
  return row ?? null;
}

/**
 * Upserts UI-safe metadata for a provider-backed secret.
 *
 * @param input - Metadata payload to persist.
 */
export async function upsertSecretMetadata(input: SecretMetadataInput): Promise<void> {
  const mutableColumns = {
    name: input.name,
    configured: input.configured ? 1 : 0,
    source: input.source,
    maskedSuffix: input.maskedSuffix ?? null,
    updatedAt: input.updatedAt,
    lastValidatedAt: input.lastValidatedAt ?? null,
    lastValidationError: input.lastValidationError ?? null,
    enabledModels: JSON.stringify(input.enabledModels),
    userId: input.userId,
    baseUrl: input.baseUrl ?? null,
    organizationId: input.organizationId ?? null,
    projectId: input.projectId ?? null,
  };
  await getDb()
    .insertInto('secret_metadata')
    .values({ id: input.id, provider: input.provider, ...mutableColumns })
    .onConflict((oc) => oc.column('id').doUpdateSet(mutableColumns))
    .execute();
}

/**
 * Switches one model of a connector on or off. The list is read and written in one
 * transaction, so two switches made at the same time both stay.
 */
// Usage: await switchConnectorModel(id, { modelId: 'gpt-5.2', enabled: true }, Date.now());
export async function switchConnectorModel(
  id: string,
  change: { readonly modelId: string; readonly enabled: boolean },
  updatedAt: number
): Promise<void> {
  await getDb()
    .transaction()
    .execute(async (transaction) => {
      const row = await transaction
        .selectFrom('secret_metadata')
        .select('enabledModels')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) return;
      const models = new Set(parseStringArray(row.enabledModels));
      if (change.enabled) models.add(change.modelId);
      else models.delete(change.modelId);
      await transaction
        .updateTable('secret_metadata')
        .set({ enabledModels: JSON.stringify([...models]), updatedAt })
        .where('id', '=', id)
        .execute();
    });
}

/** Outcome of the last credential check of a stored connector. */
export interface SecretValidationOutcome {
  validatedAt: number;
  /** Error code of a failed check, or null when the credential works. */
  error: string | null;
}

/**
 * Records a credential check without touching the settings the user can change
 * meanwhile. Returns false when the connector no longer exists.
 */
// Usage: await recordSecretValidation(id, { validatedAt: Date.now(), error: null });
export async function recordSecretValidation(
  id: string,
  outcome: SecretValidationOutcome
): Promise<boolean> {
  const { numUpdatedRows } = await getDb()
    .updateTable('secret_metadata')
    .set({
      updatedAt: outcome.validatedAt,
      lastValidatedAt: outcome.validatedAt,
      lastValidationError: outcome.error,
    })
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return numUpdatedRows > 0n;
}

/**
 * Deletes a connector metadata record.
 *
 * @param id - Connector unique identifier.
 * @param userId - User ID.
 */
export async function deleteSecretMetadata(id: string, userId: string): Promise<void> {
  const db = getDb();
  await db
    .deleteFrom('secret_metadata')
    .where('id', '=', id)
    .where((eb) => eb.or([eb('userId', '=', userId), eb('userId', 'is', null)]))
    .execute();
}
