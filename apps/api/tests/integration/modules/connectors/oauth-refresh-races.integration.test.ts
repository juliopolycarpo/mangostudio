import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { removeConnector } from '../../../../src/modules/connectors/application/remove-connector';
import { updateConnectorModels } from '../../../../src/modules/connectors/application/update-connector-models';
import { ChatGptReauthRequiredError } from '../../../../src/modules/connectors/infrastructure/chatgpt/oauth-client';
import {
  chatGptSecretName,
  createChatGptTokenService,
  getChatGptTokenService,
  setChatGptTokenServiceForTests,
} from '../../../../src/modules/connectors/infrastructure/chatgpt/token-service';
import { getSecretMetadataById } from '../../../../src/services/secret-store/metadata';
import { makeTokenBundle, makeTokenEndpointResponse } from '../../../support/chatgpt';
import { insertTestConnector, insertTestUser } from '../../../support/factories';
import {
  createMockSecretStore,
  type InMemorySecretStore,
} from '../../../support/mocks/mock-secret-store';

describe('a ChatGPT connector changed while its token is refreshed', () => {
  let userId: string;
  let connectorId: string;
  let secretStore: InMemorySecretStore;
  let answerRefresh: (response: Response) => void;

  beforeEach(async () => {
    userId = (await insertTestUser()).id;
    connectorId = (
      await insertTestConnector(userId, { provider: 'chatgpt', enabledModels: ['model-1'] })
    ).id;
    secretStore = createMockSecretStore([
      {
        secret: { service: 'mangostudio', name: chatGptSecretName(connectorId) },
        value: JSON.stringify(makeTokenBundle()),
      },
    ]);
    const refreshResponse = Promise.withResolvers<Response>();
    answerRefresh = refreshResponse.resolve;
    setChatGptTokenServiceForTests(
      createChatGptTokenService({
        secretStore,
        authBaseUrl: 'https://fake-auth.test',
        fetchImpl: () => refreshResponse.promise,
      })
    );
  });

  afterEach(() => setChatGptTokenServiceForTests(null));

  async function startRefresh() {
    const connector = await getSecretMetadataById(connectorId, userId);
    if (!connector) throw new Error(`connector ${connectorId}: expected a row | received: none`);
    return getChatGptTokenService().forceRefreshTokens(connector);
  }

  async function enableTwoModels(): Promise<void> {
    await updateConnectorModels(userId, connectorId, { modelId: 'model-1', enabled: true });
    await updateConnectorModels(userId, connectorId, { modelId: 'model-2', enabled: true });
  }

  it('keeps the models enabled during a refresh that succeeds', async () => {
    const refresh = startRefresh();
    await enableTwoModels();
    answerRefresh(Response.json(makeTokenEndpointResponse()));
    await refresh;

    expect((await getSecretMetadataById(connectorId, userId))?.enabledModels).toBe(
      '["model-1","model-2"]'
    );
  });

  it('keeps the models enabled during a refresh that asks for a new sign-in', async () => {
    const refresh = startRefresh();
    await enableTwoModels();
    answerRefresh(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(refresh).rejects.toBeInstanceOf(ChatGptReauthRequiredError);

    expect(await getSecretMetadataById(connectorId, userId)).toMatchObject({
      enabledModels: '["model-1","model-2"]',
      lastValidationError: 'CHATGPT_REAUTH_REQUIRED',
    });
  });

  it('leaves neither row nor token when the connector is removed first', async () => {
    const refresh = startRefresh();
    await removeConnector(userId, connectorId);
    answerRefresh(Response.json(makeTokenEndpointResponse()));
    await refresh;

    expect(await getSecretMetadataById(connectorId, userId)).toBeNull();
    expect([...secretStore.store.keys()]).toEqual([]);
  });

  it('leaves no token when the refresh ends in the middle of the removal', async () => {
    const refresh = startRefresh();
    const deleteSecret = secretStore.deleteSecret.bind(secretStore);
    secretStore.deleteSecret = async (secret) => {
      secretStore.deleteSecret = deleteSecret;
      const deleted = await deleteSecret(secret);
      answerRefresh(Response.json(makeTokenEndpointResponse()));
      await refresh;
      return deleted;
    };
    await removeConnector(userId, connectorId);

    expect(await getSecretMetadataById(connectorId, userId)).toBeNull();
    expect([...secretStore.store.keys()]).toEqual([]);
  });
});
