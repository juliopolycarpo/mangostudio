import type { SecretMetadataRow } from '@mangostudio/shared/types';

import type { SecretMetadataInput } from '../../../src/services/secret-store/metadata';

/**
 * An in-memory `secret_metadata` table with the reads and writes a provider secret service takes
 * as dependencies. Rows are scoped and mapped the way `services/secret-store/metadata.ts` does it,
 * every column included, so a service that drops one shows up in {@link getRows}.
 *
 * @example
 * const metadata = createMetadataHarness([row]);
 * const service = createProviderSecretService(config, { secretStore, tomlFilePath, ...metadata });
 * expect(metadata.getRows()).toEqual([row]);
 */
export function createMetadataHarness(initial: readonly SecretMetadataRow[] = []) {
  const rows = new Map(initial.map((row) => [row.id, row]));
  const isVisibleTo = (row: SecretMetadataRow, userId: string): boolean =>
    row.userId === userId || row.userId === null;

  return {
    listMetadata: (provider: string, userId: string): Promise<SecretMetadataRow[]> =>
      Promise.resolve(
        [...rows.values()].filter((row) => row.provider === provider && isVisibleTo(row, userId))
      ),
    listConfigFileNames: (provider: string): Promise<string[]> =>
      Promise.resolve(
        [...rows.values()]
          .filter((row) => row.provider === provider && row.source === 'config-file')
          .map(({ name }) => name)
      ),
    upsertMetadata: (input: SecretMetadataInput): Promise<void> => {
      rows.set(input.id, {
        id: input.id,
        name: input.name,
        // An update never moves a connector to another provider.
        provider: rows.get(input.id)?.provider ?? input.provider,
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
      });
      return Promise.resolve();
    },
    deleteMetadata: (id: string, userId: string): Promise<void> => {
      const row = rows.get(id);
      if (row && isVisibleTo(row, userId)) rows.delete(id);
      return Promise.resolve();
    },
    /** Every row of every provider and user, in insertion order. */
    getRows: (): SecretMetadataRow[] => [...rows.values()],
  };
}
