import { afterEach, describe, expect, it } from 'bun:test';

import { resolveAuthContext } from '../../../../src/services/providers/openai/model-catalog';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { insertTestUser } from '../../../support/factories';

const NEW_CONNECTOR_ENV = 'OPENAI_API_KEY_RESOLVE_NEW';
const ENABLED_CONNECTOR_ENV = 'OPENAI_API_KEY_RESOLVE_ENABLED';

afterEach(() => {
  delete process.env[NEW_CONNECTOR_ENV];
  delete process.env[ENABLED_CONNECTOR_ENV];
});

describe('resolveAuthContext', () => {
  it('prefers the connector that enables the model over an earlier one with every model off', async () => {
    const user = await insertTestUser();
    process.env[NEW_CONNECTOR_ENV] = 'sk-openai-new';
    process.env[ENABLED_CONNECTOR_ENV] = 'sk-openai-enabled';
    const connector = {
      provider: 'openai',
      configured: true,
      source: 'environment' as const,
      updatedAt: 1,
      userId: user.id,
    };
    await upsertSecretMetadata({
      ...connector,
      id: `a-new-${user.id}`,
      name: 'resolve-new',
      enabledModels: [],
      organizationId: 'org_new',
    });
    await upsertSecretMetadata({
      ...connector,
      id: `b-enabled-${user.id}`,
      name: 'resolve-enabled',
      enabledModels: ['gpt-4o'],
      organizationId: 'org_enabled',
    });

    expect(await resolveAuthContext(user.id, 'gpt-4o')).toEqual({
      apiKey: 'sk-openai-enabled',
      organizationId: 'org_enabled',
      projectId: null,
    });
    // The first connector must not serve what the second one has not switched on.
    await expect(resolveAuthContext(user.id, 'gpt-4o-mini')).rejects.toThrow(
      'No OpenAI API key is configured or enabled.'
    );
  });
});
