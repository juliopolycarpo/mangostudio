import type { ModelUnavailableDetails } from '@mangostudio/shared/generation';
import { isDeprecatedProvider } from '@mangostudio/shared/provider-settings';
import type { ProviderType } from '@mangostudio/shared/types';

import {
  getCachedModelMetadata,
  getUnifiedModelCatalog,
} from '../../../services/providers/catalog';
import { recordDeprecatedProviderAttempt } from '../../../services/providers/core/provider-observability';
import { listProvidersEnablingModel } from '../../../services/providers/core/provider-registry';
import type { ModelCapabilities } from '../../../services/providers/types';

export interface ResolveModelInput {
  requestedModel?: string;
  userId: string;
  type: 'text' | 'image';
  /**
   * Set when the turn's request depends on what the model accepts. The catalog
   * lives in memory and is empty after a restart; a named model then waits for it
   * to load instead of running with unknown capabilities.
   */
  needsCapabilities?: boolean;
}

export interface ResolvedModel {
  modelId: string;
  capabilities?: ModelCapabilities;
  providerType: ProviderType;
}

/**
 * No model to run this turn on, and why.
 *
 * One error class for both reasons because every caller already catches this
 * one, so a deprecated provider is refused at the streaming turn, the
 * non-streaming respond route, title generation, commit messages, compaction,
 * subagents and library agent strategies without any of them growing a second
 * catch. What differs is `details`, which is what the client renders.
 */
export class NoModelAvailableError extends Error {
  readonly details: ModelUnavailableDetails;

  constructor(type: 'text' | 'image', details?: ModelUnavailableDetails) {
    super(refusalMessage(type, details));
    this.name = 'NoModelAvailableError';
    this.details = details ?? { reason: 'not-configured', action: 'configure-connector' };
  }
}

function refusalMessage(type: 'text' | 'image', details?: ModelUnavailableDetails): string {
  if (details?.reason === 'provider-deprecated') {
    return `MangoStudio no longer runs ${details.provider ?? 'this provider'} models. Continue in a new chat with the ${details.targetId ?? 'vendor'} CLI, or pick another model.`;
  }
  if (details?.reason === 'model-removed') {
    return `The model "${details.modelId}" is no longer available. Pick another model, or turn it back on in its connector.`;
  }
  return type === 'text'
    ? 'No text model available. Configure a connector in Settings.'
    : 'No image model available. Configure a connector in Settings.';
}

/**
 * Refuses a turn whose model belongs to a provider MangoStudio no longer owns.
 *
 * This sits in `resolveModel` rather than in the routes because hiding a
 * provider's catalog entries does not stop it running: a chat already carrying
 * `cursor/composer-2.5` would keep reaching the deprecated provider forever.
 * One guard before provider resolution is the only placement that every path
 * to a provider passes through.
 *
 * The catalog no longer lists deprecated providers, so the model's provider is
 * recovered from the connector rows that still have it enabled.
 */
function assertProviderNotDeprecated(
  userId: string,
  modelId: string,
  providerType: ProviderType | undefined
): void {
  if (!providerType || !isDeprecatedProvider(providerType)) return;

  // The evidence the removal cycle needs: whether anything is still trying.
  recordDeprecatedProviderAttempt({ userId, provider: providerType, modelId });

  throw new NoModelAvailableError('text', {
    reason: 'provider-deprecated',
    // Deliberately not "pick another model": that one is always available in
    // the composer, and naming it as the action would bury the migration path.
    action: 'fork-with-external-runner',
    modelId,
    provider: providerType,
    ...(providerType === 'cursor' ? { targetId: 'cursor' as const } : {}),
  });
}

/**
 * The model a turn runs on, and the provider that serves it. Only a model that
 * a connector has switched on is accepted: the catalog also lists the ones
 * switched off, and a stored id outlives the switch. A named model that is off
 * is refused rather than replaced, because another one could send the chat's
 * history to a provider nobody chose for it.
 *
 * // Usage: const { modelId, providerType } = await resolveModel({ userId, type: 'text' });
 */
export async function resolveModel(input: ResolveModelInput): Promise<ResolvedModel> {
  let modelId = input.requestedModel?.trim() || '';

  if (!modelId) {
    const catalog = await getUnifiedModelCatalog(input.userId);
    const availableModels = input.type === 'text' ? catalog.textModels : catalog.imageModels;
    modelId = availableModels[0]?.modelId ?? '';
  }

  if (!modelId) {
    throw new NoModelAvailableError(input.type);
  }

  const enabledBy = await listProvidersEnablingModel(modelId, input.userId);
  const providers = enabledBy.length > 0 ? enabledBy : undefined;
  let cachedModel = getCachedModelMetadata(input.userId, modelId, providers);
  if (!cachedModel && input.needsCapabilities) {
    await getUnifiedModelCatalog(input.userId);
    cachedModel = getCachedModelMetadata(input.userId, modelId, providers);
  }
  const providerType = cachedModel?.providerType ?? enabledBy[0];

  assertProviderNotDeprecated(input.userId, modelId, providerType);

  if (enabledBy.length === 0 || !providerType) {
    throw new NoModelAvailableError(input.type, {
      reason: 'model-removed',
      action: 'select-model',
      modelId,
    });
  }

  const capabilities = cachedModel?.capabilities;
  return {
    modelId,
    ...(capabilities ? { capabilities } : {}),
    providerType,
  };
}
