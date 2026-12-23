import type {
  CreateApiKeyBody,
  CreateApiKeyResponse,
  ListApiKeysResponse,
} from '@mangostudio/shared/api-keys';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function listApiKeys(): Promise<ListApiKeysResponse> {
  return unwrapApi(client.api['api-keys'].get());
}

export function createApiKey(body: CreateApiKeyBody): Promise<CreateApiKeyResponse> {
  return unwrapApi(client.api['api-keys'].post(body));
}

export async function revokeApiKey(id: string): Promise<void> {
  await unwrapApi(client.api['api-keys']({ id }).delete());
}
