import type { ProviderType } from '@mangostudio/shared/types';

import type { AIProvider } from '../types';
import { getProvider, getProviderForModel } from './provider-registry';

/**
 * The provider that serves a resolved model. The type found while resolving the
 * model wins; without one, the model is looked up among the user's connectors.
 *
 * Throws when neither names a registered provider.
 * // Usage: const provider = await getProviderForResolvedModel(resolvedModel, userId);
 */
export async function getProviderForResolvedModel(
  model: { readonly modelId: string; readonly providerType?: ProviderType },
  userId: string
): Promise<AIProvider> {
  return model.providerType
    ? getProvider(model.providerType)
    : getProviderForModel(model.modelId, userId);
}
