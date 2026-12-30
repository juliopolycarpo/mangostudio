import type { ApiKeyScope } from '@mangostudio/shared/api-keys';

import { getApiKeyApi } from '../../src/auth';
import { getDb } from '../../src/db/database';
import { updateAppSettings } from '../../src/modules/app-settings/application/app-settings-service';

export interface TestApiKey {
  readonly id: string;
  /** What a client sends as `x-api-key`. */
  readonly key: string;
}

/** Turns external API access on for a user and creates a real key of theirs. */
export async function createUsableApiKey(userId: string, scope: ApiKeyScope): Promise<TestApiKey> {
  await updateAppSettings(getDb(), userId, { externalApiSettings: { enabled: true } });
  const { id, key } = await getApiKeyApi().createApiKey({ body: { userId, metadata: { scope } } });
  return { id, key };
}
