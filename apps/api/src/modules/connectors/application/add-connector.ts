/**
 * Use case: add a new connector for any provider.
 */

import { randomUUID } from 'node:crypto';

import type { AddConnectorBody, Connector } from '@mangostudio/shared/connectors';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { isDeprecatedProvider } from '@mangostudio/shared/provider-settings';

import { invalidateUnifiedCatalog } from '../../../services/providers/catalog';
import { invalidateProviderModelCache } from '../../../services/providers/core/provider-registry';
import {
  runExclusiveConfigFileWork,
  runExclusiveEnvironmentKeyWork,
} from '../../../services/providers/core/secret-service';
import { publishModelCatalogInvalidation } from '../../../services/realtime/settings-invalidation';
import { maskSecret } from '../../../utils/secrets';
import { toConnector } from '../domain/connector';
import {
  getSecretMetadataById,
  upsertSecretMetadata,
} from '../infrastructure/connector-repository';
import { validateProviderKey } from '../infrastructure/provider-validation';
import {
  findTakenEnvironmentVariable,
  isConfigFileKeyNameTaken,
  persistSecret,
  removeSecret,
} from '../infrastructure/secret-persistence';

export class ConnectorValidationError extends Error {
  constructor(
    message: string,
    public readonly code: string = ERROR_CODES.VALIDATION,
    // Literals, not `number`, so `status(error.status, ...)` types into Eden's error channel.
    public readonly status: 400 | 409 | 410 | 422 = 400
  ) {
    super(message);
    this.name = 'ConnectorValidationError';
  }
}

export async function addConnector(
  userId: string,
  body: AddConnectorBody,
  writerId?: string
): Promise<Connector> {
  const provider = body.provider ?? 'gemini';
  const apiKey = body.apiKey.trim();

  if (!apiKey) throw new ConnectorValidationError('API Key cannot be empty.');

  // Enforced here rather than only in the picker, because the picker is not the
  // only way in: the endpoint accepts a provider whether or not a form rendered
  // it. Editing and deleting an existing connector stay allowed — this closes
  // new setup, not the connectors people already have.
  if (isDeprecatedProvider(provider)) {
    throw new ConnectorValidationError(
      `MangoStudio no longer offers ${provider} as a provider. Existing connectors and their secrets are kept for editing or removal but no longer run turns; new ones are not accepted.`,
      ERROR_CODES.UNSUPPORTED,
      410
    );
  }

  // ChatGPT refresh tokens rotate on every refresh; the user-edited config-file
  // and environment backends cannot follow that rotation, so only the OS secret
  // store is a valid home for the token bundle.
  if (provider === 'chatgpt' && body.source !== 'bun-secrets') {
    throw new ConnectorValidationError(
      'ChatGPT connectors can only be stored in the OS secret store (bun-secrets).'
    );
  }

  if (provider === 'openai-compatible' && !body.baseUrl?.trim()) {
    throw new ConnectorValidationError(
      'baseUrl is required for openai-compatible connectors.',
      ERROR_CODES.VALIDATION,
      400
    );
  }

  await validateProviderKey(provider, apiKey, {
    baseUrl: body.baseUrl,
    organizationId: provider === 'openai' ? body.organizationId : undefined,
    projectId: provider === 'openai' ? body.projectId : undefined,
  });

  const id = randomUUID();
  const timestamp = Date.now();

  const store = async () => {
    // One config file serves every user, so writing a used name replaces its key.
    if (body.source === 'config-file' && (await isConfigFileKeyNameTaken(provider, body.name))) {
      throw new ConnectorValidationError(
        `The config file already has a key named "${body.name}" for ${provider}. Choose another name.`,
        ERROR_CODES.CONFLICT,
        409
      );
    }

    if (body.source === 'environment') {
      const envVar = await findTakenEnvironmentVariable(provider, body.name);
      if (envVar) {
        throw new ConnectorValidationError(
          `The name "${body.name}" stores its key as ${envVar}, which is already in use. Choose another name.`,
          ERROR_CODES.CONFLICT,
          409
        );
      }
    }

    await persistSecret(id, body.name, provider, body.source, apiKey);

    try {
      await upsertSecretMetadata({
        id,
        name: body.name,
        provider,
        configured: true,
        source: body.source,
        maskedSuffix: maskSecret(apiKey),
        updatedAt: timestamp,
        lastValidatedAt: timestamp,
        enabledModels: [],
        userId,
        baseUrl: provider === 'deepseek' ? body.baseUrl?.trim() || null : (body.baseUrl ?? null),
        organizationId: provider === 'openai' ? (body.organizationId ?? null) : null,
        projectId: provider === 'openai' ? (body.projectId ?? null) : null,
      });
    } catch (error) {
      // Without its row the name would stay taken.
      if (body.source !== 'bun-secrets') {
        await removeSecret(id, body.name, provider, body.source).catch((cleanupError: unknown) => {
          console.error(
            '[connectors] Failed to remove the key of an unsaved connector:',
            cleanupError
          );
        });
      }
      throw error;
    }
  };
  if (body.source === 'config-file') await runExclusiveConfigFileWork(provider, store);
  else if (body.source === 'environment') await runExclusiveEnvironmentKeyWork(store);
  else await store();

  invalidateProviderModelCache(provider, userId);
  invalidateUnifiedCatalog(userId);
  publishModelCatalogInvalidation(userId, writerId);

  const meta = await getSecretMetadataById(id, userId);
  if (!meta) throw new Error(`Connector ${id} not found after upsert`);
  return toConnector(meta);
}
