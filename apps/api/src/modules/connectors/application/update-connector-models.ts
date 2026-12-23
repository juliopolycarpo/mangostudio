/**
 * Use case: update the enabled-models list for a connector.
 */

import type { ProviderType } from '@mangostudio/shared/types';

import { recalculateUnifiedCatalog } from '../../../services/providers/catalog';
import { invalidateProviderRuntimeCache } from '../../../services/providers/core/provider-registry';
import {
  getSecretMetadataById,
  upsertSecretMetadata,
} from '../infrastructure/connector-repository';
import { ConnectorNotFoundError } from './connector-errors';

export async function updateConnectorModels(
  userId: string,
  id: string,
  enabledModels: string[]
): Promise<void> {
  const meta = await getSecretMetadataById(id, userId);
  if (!meta) throw new ConnectorNotFoundError();

  await upsertSecretMetadata({
    id: meta.id,
    name: meta.name,
    provider: meta.provider,
    configured: Boolean(meta.configured),
    source: meta.source,
    maskedSuffix: meta.maskedSuffix ?? null,
    updatedAt: Date.now(),
    lastValidatedAt: meta.lastValidatedAt ?? null,
    lastValidationError: meta.lastValidationError ?? null,
    enabledModels,
    userId: meta.userId,
    baseUrl: meta.baseUrl ?? null,
    organizationId: meta.organizationId ?? null,
    projectId: meta.projectId ?? null,
  });

  recalculateUnifiedCatalog(userId);
  // Every user runs on a shared connector, so its change reaches all of them.
  invalidateProviderRuntimeCache(meta.provider as ProviderType, meta.userId ?? undefined);
}
