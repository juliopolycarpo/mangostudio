/**
 * In-memory provider registry.
 * Providers register themselves at startup; callers resolve them by type.
 */

import type { ProviderType } from '@mangostudio/shared/types';

import { getDb } from '../../../db/database';
import { createDiagnosticLogger } from '../../../lib/logger';
import { parseStringArray } from '../../../utils/json';
import type { AIProvider } from '../types';

const registryLogger = createDiagnosticLogger('provider-registry');

const registry = new Map<ProviderType, AIProvider>();

/**
 * Registers an AI provider. Calling this again with the same type replaces
 * the existing registration (useful in tests).
 */
export function registerProvider(provider: AIProvider): void {
  registry.set(provider.providerType, provider);
}

/**
 * Returns the registered provider for the given type.
 * Throws if the provider has not been registered.
 */
export function getProvider(type: ProviderType): AIProvider {
  const provider = registry.get(type);
  if (!provider) {
    throw new Error(`AI provider '${type}' is not registered.`);
  }
  return provider;
}

/**
 * Returns the list of all currently registered provider types.
 */
export function listRegisteredProviderTypes(): ProviderType[] {
  return Array.from(registry.keys());
}

/**
 * Clears the cached model listing for a single provider.
 */
export function invalidateProviderModelCache(type: ProviderType, userId?: string): void {
  registry.get(type)?.invalidateModelCache?.(userId);
}

/**
 * Clears which connector and key each model of a provider runs on, for one user
 * or for all. Unlike {@link invalidateProviderModelCache} it keeps the model
 * listing, so the vendor is not asked again.
 */
export function invalidateProviderRuntimeCache(type: ProviderType, userId?: string): void {
  registry.get(type)?.invalidatePreparedRuntime?.(userId);
}

/**
 * Removes all registered providers. Intended for test isolation only.
 */
export function clearRegistry(): void {
  registry.clear();
}

/**
 * The providers with a connector that has the model switched on, read from the
 * connectors every time: a switch counts from the next turn.
 *
 * // Usage: const providers = await listProvidersEnablingModel('gpt-5.2', userId)
 */
export async function listProvidersEnablingModel(
  modelName: string,
  userId: string
): Promise<ProviderType[]> {
  const rows = await getDb()
    .selectFrom('secret_metadata')
    .select(['provider', 'enabledModels'])
    .where((eb) => eb.or([eb('userId', '=', userId), eb('userId', 'is', null)]))
    .execute();

  const providers = new Set<ProviderType>();
  for (const row of rows) {
    try {
      if (parseStringArray(row.enabledModels).includes(modelName)) {
        providers.add(row.provider as ProviderType);
      }
    } catch {
      registryLogger.warn('malformed_enabled_models', { provider: row.provider });
    }
  }
  return [...providers];
}
