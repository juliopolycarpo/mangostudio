import { afterEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import {
  getProvider,
  invalidateProviderRoutingCache,
} from '../../../../src/services/providers/core/provider-registry';
import { getProviderForResolvedModel } from '../../../../src/services/providers/core/resolved-model-provider';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';

const USER_ID = 'user-resolved-model-provider';
const MODEL = 'resolved-provider-model';

async function connectModelToAnthropic(): Promise<void> {
  await ensureTestUsers({ id: USER_ID, name: 'Resolved', email: `${USER_ID}@mangostudio.test` });
  await insertTestConnector(USER_ID, {
    id: `${USER_ID}-connector`,
    provider: 'anthropic',
    enabledModels: [MODEL],
  });
  invalidateProviderRoutingCache(USER_ID);
}

afterEach(async () => {
  await getDb().deleteFrom('secret_metadata').where('userId', '=', USER_ID).execute();
  invalidateProviderRoutingCache(USER_ID);
});

describe('getProviderForResolvedModel', () => {
  it('uses the resolved provider type, even when a connector would route elsewhere', async () => {
    await connectModelToAnthropic();

    const provider = await getProviderForResolvedModel(
      { modelId: MODEL, providerType: 'gemini' },
      USER_ID
    );

    expect(provider).toBe(getProvider('gemini'));
  });

  it('routes by connector when the model was resolved without a type', async () => {
    await connectModelToAnthropic();

    const provider = await getProviderForResolvedModel({ modelId: MODEL }, USER_ID);

    expect(provider).toBe(getProvider('anthropic'));
  });

  it('rejects a model no connector serves', async () => {
    await expect(getProviderForResolvedModel({ modelId: 'nobody' }, USER_ID)).rejects.toThrow(
      'nobody'
    );
  });
});
