/**
 * Use case: remove a connector and its stored secret.
 */

import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';
import type { ProviderType, SecretMetadataRow } from '@mangostudio/shared/types';

import { createDiagnosticLogger } from '../../../lib/logger';
import { invalidateUnifiedCatalog } from '../../../services/providers/catalog';
import { invalidateProviderModelCache } from '../../../services/providers/core/provider-registry';
import {
  runExclusiveConfigFileWork,
  runExclusiveEnvironmentKeyWork,
} from '../../../services/providers/core/secret-service';
import { publishModelCatalogInvalidation } from '../../../services/realtime/settings-invalidation';
import { isReadOnlySharedConnector } from '../domain/connector';
import { getChatGptTokenService } from '../infrastructure/chatgpt/token-service';
import {
  deleteSecretMetadata,
  getSecretMetadataById,
} from '../infrastructure/connector-repository';
import { removeSecret } from '../infrastructure/secret-persistence';
import {
  ConnectorKeyNotRemovedError,
  ConnectorNotFoundError,
  ConnectorOwnershipError,
} from './connector-errors';

const connectorLogger = createDiagnosticLogger('connectors');

/** Key first: when it cannot be removed, the connector stays and can be deleted later. */
async function removeKeyAndRow(
  userId: string,
  meta: SecretMetadataRow
): Promise<StoredSecretsLeft | undefined> {
  let secretsLeft: StoredSecretsLeft | undefined;
  try {
    secretsLeft = await removeSecret(
      meta.id,
      meta.name,
      meta.provider as ProviderType,
      meta.source
    );
  } catch (error) {
    throw new ConnectorKeyNotRemovedError(meta.source, error);
  }
  await deleteSecretMetadata(meta.id, userId);
  return secretsLeft;
}

/**
 * Removes the key and the row of a connector whose key is in a file. The keys
 * there are found by name, so the row is read again under the lock: another
 * deletion may have freed the name and a new connector may have taken it.
 */
async function removeFileConnector(userId: string, id: string): Promise<void> {
  const meta = await getSecretMetadataById(id, userId);
  if (meta) await removeKeyAndRow(userId, meta);
}

/** Removes a connector and returns what the keychain would not give up of its key. */
export async function removeConnector(
  userId: string,
  id: string,
  writerId?: string
): Promise<StoredSecretsLeft | undefined> {
  const meta = await getSecretMetadataById(id, userId);
  if (!meta) throw new ConnectorNotFoundError();
  if (isReadOnlySharedConnector(meta)) throw new ConnectorOwnershipError();

  let secretsLeft: StoredSecretsLeft | undefined;
  if (meta.provider === 'chatgpt') {
    // Row first: a token refresh in flight drops its token once the row is gone,
    // and one that still found the row stored its token before this deletion.
    await deleteSecretMetadata(meta.id, userId);
    secretsLeft = await getChatGptTokenService().deleteBundle(meta.id);
  } else if (meta.source === 'config-file') {
    await runExclusiveConfigFileWork(meta.provider as ProviderType, () =>
      removeFileConnector(userId, id)
    );
  } else if (meta.source === 'environment') {
    await runExclusiveEnvironmentKeyWork(() => removeFileConnector(userId, id));
  } else {
    secretsLeft = await removeKeyAndRow(userId, meta);
  }
  // Every user runs on a shared connector (no owner), so its removal reaches all of them.
  const affectedUserId = meta.userId ?? undefined;
  invalidateProviderModelCache(meta.provider as ProviderType, affectedUserId);
  invalidateUnifiedCatalog(affectedUserId);
  publishModelCatalogInvalidation(affectedUserId, writerId);

  connectorLogger.info('connector_deleted', { id, provider: meta.provider, source: meta.source });
  return secretsLeft;
}
