import {
  API_KEY_MAX_PER_USER,
  type ApiKeySummary,
  type CreateApiKeyBody,
  type CreateApiKeyResponse,
  type ListApiKeysResponse,
} from '@mangostudio/shared/api-keys';
import { ERROR_CODES, type ErrorCode } from '@mangostudio/shared/errors';
import { isAPIError } from 'better-auth/api';
import type { Kysely } from 'kysely';

import {
  type ApiKeyPluginApi,
  type ApiKeyPluginRecord,
  getApiKeyApi,
  resolveApiKeyScope,
} from '../../../auth';
import { getDb } from '../../../db/database';
import { withFullDurability } from '../../../db/durability';
import type { Database } from '../../../db/types';
import { createKeyedLock } from '../../../lib/keyed-lock';
import { apiKeyConnections } from '../../../plugins/api-key-connections';

const SECONDS_PER_DAY = 86_400;
/** Creating a key counts the user's keys first, so one user's creations run one at a time. */
const userCreateLock = createKeyedLock();

export interface ApiKeyRequestContext {
  userId: string;
  headers: Headers;
}

export class ApiKeyServiceError extends Error {
  constructor(
    message: string,
    // Literals, not `number`, so `status(error.status, ...)` types into Eden's error channel.
    readonly status: 400 | 404,
    readonly code: ErrorCode
  ) {
    super(message);
    this.name = 'ApiKeyServiceError';
  }
}

function toDateTime(value: Date): string {
  return value.toISOString();
}

function toNullableDateTime(value: Date | null): string | null {
  return value ? toDateTime(value) : null;
}

function toApiKeySummary(record: ApiKeyPluginRecord): ApiKeySummary {
  return {
    id: record.id,
    name: record.name,
    scope: resolveApiKeyScope(record.metadata),
    start: record.start,
    createdAt: toDateTime(record.createdAt),
    expiresAt: toNullableDateTime(record.expiresAt),
    lastUsedAt: toNullableDateTime(record.lastRequest),
  };
}

async function listOwnedRecords(
  context: ApiKeyRequestContext,
  api: ApiKeyPluginApi
): Promise<ApiKeyPluginRecord[]> {
  const result = await api.listApiKeys({
    headers: context.headers,
    query: { sortBy: 'createdAt', sortDirection: 'desc' },
  });

  // Better Auth scopes this endpoint to the session user. Keep the owner
  // filter at the third-party boundary so an upstream regression cannot leak
  // another account's key metadata.
  return result.apiKeys.filter((key) => key.referenceId === context.userId);
}

export async function listApiKeys(
  context: ApiKeyRequestContext,
  api: ApiKeyPluginApi = getApiKeyApi()
): Promise<ListApiKeysResponse> {
  const records = await listOwnedRecords(context, api);
  return { keys: records.map(toApiKeySummary) };
}

export function createApiKey(
  context: ApiKeyRequestContext,
  body: CreateApiKeyBody,
  api: ApiKeyPluginApi = getApiKeyApi()
): Promise<CreateApiKeyResponse> {
  return userCreateLock.runExclusive(context.userId, async () => {
    const records = await listOwnedRecords(context, api);
    const activeKeyCount = records.filter(
      (key) => !key.expiresAt || key.expiresAt.getTime() > Date.now()
    ).length;

    if (activeKeyCount >= API_KEY_MAX_PER_USER) {
      throw new ApiKeyServiceError(
        'API key limit reached. Revoke a key before creating another.',
        400,
        ERROR_CODES.API_KEY_LIMIT_REACHED
      );
    }

    const created = await api.createApiKey({
      body: {
        userId: context.userId,
        name: body.name.trim(),
        metadata: { scope: body.scope },
        ...(body.expiresInDays !== undefined && {
          expiresIn: body.expiresInDays * SECONDS_PER_DAY,
        }),
      },
    });

    return { key: created.key, summary: toApiKeySummary(created) };
  });
}

export async function revokeApiKey(
  context: ApiKeyRequestContext,
  keyId: string,
  api: ApiKeyPluginApi = getApiKeyApi(),
  db: Kysely<Database> = getDb()
): Promise<void> {
  const records = await listOwnedRecords(context, api);
  if (!records.some((key) => key.id === keyId)) {
    throw new ApiKeyServiceError('API key not found.', 404, ERROR_CODES.NOT_FOUND);
  }

  try {
    // Durable: after a power loss a key the user was told is revoked must not work
    // again. Better Auth deletes it on the shared connection, so the level is
    // raised around the call rather than inside it.
    const result = await withFullDurability(db, 'api_key_revoke', async () => {
      const deletion = await api.deleteApiKey({ body: { keyId }, headers: context.headers });
      // An expired key is not Better Auth's to delete; see `KeepExpiredApiKeys`.
      await db
        .deleteFrom('apikey')
        .where('id', '=', keyId)
        .where('referenceId', '=', context.userId)
        .execute();
      return deletion;
    });
    if (!result.success) throw new Error('API key deletion did not succeed');
    apiKeyConnections.close(keyId);
  } catch (error) {
    // The key may have been revoked between the owner check and deletion.
    if (isAPIError(error) && error.statusCode === 404) {
      throw new ApiKeyServiceError('API key not found.', 404, ERROR_CODES.NOT_FOUND);
    }
    throw error;
  }
}
