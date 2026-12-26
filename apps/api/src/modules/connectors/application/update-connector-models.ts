/**
 * Use case: switch one model of a connector on or off.
 */

import type { UpdateConnectorModelsBody } from '@mangostudio/shared/connectors';
import type { ProviderType } from '@mangostudio/shared/types';

import { recalculateUnifiedCatalog } from '../../../services/providers/catalog';
import { invalidateProviderRuntimeCache } from '../../../services/providers/core/provider-registry';
import { publishModelCatalogInvalidation } from '../../../services/realtime/settings-invalidation';
import {
  getSecretMetadataById,
  switchConnectorModel,
} from '../infrastructure/connector-repository';
import { ConnectorNotFoundError } from './connector-errors';

export async function updateConnectorModels(
  userId: string,
  id: string,
  change: UpdateConnectorModelsBody,
  writerId?: string
): Promise<void> {
  const meta = await getSecretMetadataById(id, userId);
  if (!meta) throw new ConnectorNotFoundError();

  await switchConnectorModel(meta.id, change, Date.now());

  // Every user runs on a shared connector (no owner), so its change reaches all of them.
  const affectedUserId = meta.userId ?? undefined;
  recalculateUnifiedCatalog(affectedUserId);
  invalidateProviderRuntimeCache(meta.provider as ProviderType, affectedUserId);
  publishModelCatalogInvalidation(affectedUserId, writerId);
}
