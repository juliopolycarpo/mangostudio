/**
 * Use case: update the enabled-models list for a connector.
 */

import type { ProviderType } from '@mangostudio/shared/types';

import { recalculateUnifiedCatalog } from '../../../services/providers/catalog';
import { invalidateProviderRuntimeCache } from '../../../services/providers/core/provider-registry';
import { publishModelCatalogInvalidation } from '../../../services/realtime/settings-invalidation';
import {
  getSecretMetadataById,
  upsertSecretMetadata,
} from '../infrastructure/connector-repository';
import { ConnectorNotFoundError } from './connector-errors';

export async function updateConnectorModels(
  userId: string,
  id: string,
  enabledModels: string[],
  writerId?: string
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

  // Every user runs on a shared connector (no owner), so its change reaches all of them.
  const affectedUserId = meta.userId ?? undefined;
  recalculateUnifiedCatalog(affectedUserId);
  invalidateProviderRuntimeCache(meta.provider as ProviderType, affectedUserId);
  publishModelCatalogInvalidation(affectedUserId, writerId);
}
