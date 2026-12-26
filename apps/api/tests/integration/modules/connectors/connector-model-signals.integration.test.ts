import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  REALTIME_WRITER_ID_HEADER,
  type RealtimeInvalidateEvent,
  RealtimeInvalidateMessageSchema,
  SETTINGS_TOPIC,
} from '@mangostudio/shared/realtime';
import Value from 'typebox/value';

import { getDb } from '../../../../src/db/database';
import { connectorRoutes } from '../../../../src/modules/connectors/http/connectors-routes';
import { createProviderSecretService } from '../../../../src/services/providers/core/secret-service';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../../src/services/realtime/realtime-bus';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { makeOpenAISuccessFetch, withFetch } from '../../../support/connectors';
import { insertTestConnector, insertTestUser, type UserFixture } from '../../../support/factories';
import { createAuthenticatedApiTestApp } from '../../../support/harness/create-api-test-app';
import { jsonRequest } from '../../../support/harness/json-request';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
// Registers the catalog's `config.toml` listener, as the running hub does.
import '../../../../src/services/providers/catalog';

const CONNECTOR_NAME = 'signalled-key';

let owner: UserFixture;
let other: UserFixture;
let ownerEvents: RealtimeInvalidateEvent[];
let otherEvents: RealtimeInvalidateEvent[];
let restoreAuth: () => void = () => {};

beforeEach(async () => {
  owner = await insertTestUser();
  other = await insertTestUser();
  const bus = createRealtimeBus();
  setRealtimeBusForTests(bus);
  ownerEvents = [];
  otherEvents = [];
  bus.subscribe(owner.id, (event) => {
    ownerEvents.push(event);
  });
  bus.subscribe(other.id, (event) => {
    otherEvents.push(event);
  });
});

afterEach(async () => {
  setRealtimeBusForTests(undefined);
  restoreAuth();
  await getDb().deleteFrom('secret_metadata').where('name', '=', CONNECTOR_NAME).execute();
});

function connectorApp() {
  const { app, restore } = createAuthenticatedApiTestApp(owner, connectorRoutes);
  restoreAuth = restore;
  return app;
}

/** The `models` frame a connector write publishes, naming the tab when it said which. */
function modelsFrame(writerId?: string): RealtimeInvalidateEvent {
  return {
    type: 'invalidate',
    topic: SETTINGS_TOPIC,
    scopes: ['models'],
    ...(writerId === undefined ? {} : { writerId }),
  };
}

const WRITER = { [REALTIME_WRITER_ID_HEADER]: 'tab-a' };

describe('connector writes announce the model list', () => {
  it('after a connector is added', async () => {
    const app = connectorApp();

    const response = await withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
      app.handle(
        jsonRequest(
          '/connectors',
          'POST',
          {
            name: CONNECTOR_NAME,
            apiKey: 'sk-live-signal',
            source: 'config-file',
            provider: 'openai',
          },
          WRITER
        )
      )
    );

    expect(response.status).toBe(200);
    expect(ownerEvents).toEqual([modelsFrame('tab-a')]);
    expect(otherEvents).toEqual([]);
    expect(Value.Check(RealtimeInvalidateMessageSchema, ownerEvents[0])).toBe(true);
  });

  it('after its models are switched', async () => {
    const connector = await insertTestConnector(owner.id, { provider: 'openai' });

    const response = await connectorApp().handle(
      jsonRequest(
        `/connectors/${connector.id}/models`,
        'PATCH',
        { modelId: 'gpt-test', enabled: false },
        WRITER
      )
    );

    expect(response.status).toBe(200);
    expect(ownerEvents).toEqual([modelsFrame('tab-a')]);
    expect(otherEvents).toEqual([]);
  });

  it('after it is removed', async () => {
    const connector = await insertTestConnector(owner.id, {
      provider: 'openai',
      source: 'environment',
    });

    const response = await connectorApp().handle(
      new Request(`http://localhost/connectors/${connector.id}`, { method: 'DELETE' })
    );

    expect(response.status).toBe(200);
    expect(ownerEvents).toEqual([modelsFrame()]);
    expect(otherEvents).toEqual([]);
  });

  it('to every user when the connector is shared', async () => {
    const id = `shared-signal-${owner.id}`;
    await upsertSecretMetadata({
      id,
      name: CONNECTOR_NAME,
      provider: 'openai',
      configured: true,
      source: 'config-file',
      updatedAt: 1,
      enabledModels: [],
      userId: null,
    });

    const response = await connectorApp().handle(
      jsonRequest(`/connectors/${id}/models`, 'PATCH', { modelId: 'gpt-test', enabled: true })
    );

    expect(response.status).toBe(200);
    expect(ownerEvents).toEqual([modelsFrame()]);
    expect(otherEvents).toEqual([modelsFrame()]);
  });

  it('to every user when a key is added to config.toml', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mango-signal-key-'));
    const tomlFilePath = join(directory, 'config.toml');
    writeFileSync(tomlFilePath, `[openai_api_keys]\n${CONNECTOR_NAME} = "sk-live-by-hand"\n`);
    try {
      await createProviderSecretService(
        { provider: 'openai', tomlSection: 'openai_api_keys', envVarPrefix: 'OPENAI_API_KEY' },
        { tomlFilePath }
      ).syncConfigFileConnectors(owner.id);
    } finally {
      removeFixtureDirSync({ role: 'config file', path: directory });
    }

    expect(ownerEvents).toEqual([modelsFrame()]);
    expect(otherEvents).toEqual([modelsFrame()]);
  });
});
