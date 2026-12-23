import { afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { writeFileSync } from 'node:fs';

import { ModelCatalogResponseSchema } from '@mangostudio/shared/catalog';
import { ConnectorStatusSchema } from '@mangostudio/shared/connectors';
import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { TEST_MANAGED_CONFIG_PATH } from '../../../src/lib/config';
import { settingsRoutes } from '../../../src/routes/settings';
import {
  getProvider,
  registerProvider,
} from '../../../src/services/providers/core/provider-registry';
import { OpenAIAuthError, OpenAIConfigError } from '../../../src/services/providers/openai/index';
import type { AIProvider } from '../../../src/services/providers/types';
import {
  getSecretMetadataById,
  listSecretMetadata,
  upsertSecretMetadata,
} from '../../../src/services/secret-store/metadata';
import { bunSecretStore } from '../../../src/services/secret-store/store';
import {
  allowAnyBaseUrl,
  type ConnectorListPayload,
  type ConnectorPayload,
  ConnectorResponseSchema,
  type ErrorPayload,
  makeModelsEndpointFetch,
  makeOpenAISuccessFetch,
  type ModelCatalogPayload,
  type SuccessPayload,
  withFetch,
} from '../../support/connectors';
import { ensureTestUsers, insertTestConnector, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { InMemorySecretStore } from '../../support/mocks/mock-secret-store';
import { moduleMockerFor } from '../../support/mocks/module-mocks';

const mockModule = moduleMockerFor(import.meta.dir);

const TEST_USER = {
  id: 'test-user-connectors',
  name: 'Test User',
  email: 'test-connectors@mangostudio.test',
};

const CURSOR_CONNECTOR_USER = {
  id: 'test-user-cursor-connectors',
  name: 'Cursor Test User',
  email: 'test-cursor-connectors@mangostudio.test',
};

let restoreAuth: (() => void) | null = null;

/*
 * Every `describe` seeds — with `ensureTestUsers`, from tests/support/factories
 * — the identities *it* authenticates as, and no others. Sharing a seed across
 * blocks makes the file order-dependent: `beforeAll` runs per `describe`, so a
 * block that reads a row a sibling block inserted only passes while the runner
 * happens to schedule them in that order. It did not under `--randomize` — see
 * the block comment on the project-scoped block.
 */

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

describe('settings connectors routes', () => {
  beforeAll(() => ensureTestUsers(TEST_USER));

  it('GET /settings/connectors returns empty connector list for a new user', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/connectors'));

    expect(response.status).toBe(200);

    const payload = (await response.json()) as ConnectorListPayload;
    expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);
    expect(payload.connectors.filter((connector) => connector.userId === TEST_USER.id)).toEqual([]);
  });

  it('GET /settings/models returns resolved catalog for a new user', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/models'));

    expect(response.status).toBe(200);

    const payload = (await response.json()) as ModelCatalogPayload;
    expect(Value.Check(ModelCatalogResponseSchema, payload)).toBe(true);
    // Cold-start now awaits refresh — status must not be 'idle'
    expect(payload.status).not.toBe('idle');
    // No connectors configured → no models enabled
    expect(payload.textModels).toEqual([]);
    expect(payload.imageModels).toEqual([]);
  });

  it('GET /settings/secrets/gemini (alias) returns empty connector list', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/secrets/gemini'));

    expect(response.status).toBe(200);

    const payload = (await response.json()) as ConnectorListPayload;
    expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);
    expect(payload.connectors.filter((connector) => connector.userId === TEST_USER.id)).toEqual([]);
  });

  it('GET /settings/connectors hides shared openai-compatible config-file connectors without baseUrl', async () => {
    await upsertSecretMetadata({
      id: 'shared-compat-without-base-url',
      name: 'shared-compat-without-base-url',
      provider: 'openai-compatible',
      configured: true,
      source: 'config-file',
      maskedSuffix: '****...9999',
      updatedAt: Date.now(),
      enabledModels: [],
      userId: null,
      baseUrl: null,
    });

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/connectors'));

    expect(response.status).toBe(200);

    const payload = (await response.json()) as ConnectorListPayload;
    expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);
    expect(
      payload.connectors.some((connector) => connector.id === 'shared-compat-without-base-url')
    ).toBe(false);
  });

  it('GET /settings/connectors does not return placeholder config-file connectors from local dev config', async () => {
    // The dev config this asserts on is written here, by name and by value.
    // It used to assert the absence of three names that *sibling* `describe`
    // blocks create — which the managed config file is wiped between tests to
    // prevent, so those names could never appear and all three assertions
    // passed against nothing, in every order.
    //
    // Writing the file has a side effect worth naming: `listConnectors` syncs
    // *every* registered provider, and a provider whose TOML section is absent
    // reconciles to "no config-file connectors" — deleting every
    // `source: 'config-file'` row visible to this caller (its own plus the
    // shared `userId: null` ones). That is production behaviour, not a test
    // artifact, but it means this test destroys shared config-file rows a
    // sibling test left behind (measured: the `shared-compat-without-base-url`
    // row from the test above). Nothing in the suite reads such a row across
    // tests today; a future one must create its own row inside its own test.
    //
    // Two entries, one rejected by `isPlaceholderConfigSecretValue` and one
    // accepted; the accepted one is what keeps the rejection assertion honest.
    const PLACEHOLDER_CONNECTOR_NAME = 'openai-placeholder-from-dev-config';
    const REAL_CONFIG_CONNECTOR_NAME = 'openai-real-from-dev-config';
    writeFileSync(
      TEST_MANAGED_CONFIG_PATH,
      [
        '[openai_api_keys]',
        `${PLACEHOLDER_CONNECTOR_NAME} = "your-secret-key-here"`,
        `${REAL_CONFIG_CONNECTOR_NAME} = "sk-live-openai-config-aaaa"`,
        '',
      ].join('\n')
    );

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    try {
      const response = await app.handle(new Request('http://localhost/settings/connectors'));

      expect(response.status).toBe(200);

      const payload = (await response.json()) as ConnectorListPayload;
      expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);

      const connectorNames = payload.connectors.map((connector) => connector.name);
      expect(connectorNames).not.toContain(PLACEHOLDER_CONNECTOR_NAME);
      // The tripwire. Absence is only evidence while the sync that would have
      // surfaced the entry actually ran; a real key from the same file proves
      // it did, so this test can never pass on an empty list again.
      expect(connectorNames).toContain(REAL_CONFIG_CONNECTOR_NAME);
    } finally {
      // Config-file sync stores its rows as shared ones (`userId` null) and
      // nothing truncates the table between tests, so the real entry would
      // otherwise stay visible to every file that runs later in the lane.
      await getDb()
        .deleteFrom('secret_metadata')
        .where('name', 'in', [PLACEHOLDER_CONNECTOR_NAME, REAL_CONFIG_CONNECTOR_NAME])
        .execute();
    }
  });

  it('GET /settings/connectors omits a connector owned by another user', async () => {
    // The scoping half of the list contract, which nothing else pins: the
    // empty-list test above filters by `userId` before asserting, so it cannot
    // notice a regression that starts handing out other people's rows.
    //
    // Both identities are minted per test rather than reusing `TEST_USER`, so
    // neither row is visible to any other test and none of this needs cleaning
    // up — the "own your own state" convention in docs/reference/testing.md,
    // instead of a hand-maintained delete list that the next row can outgrow.
    const otherUser = await insertTestUser();
    const caller = await insertTestUser();
    const foreignConnector = await insertTestConnector(otherUser.id, {
      name: 'connector-owned-by-another-user',
      provider: 'openai',
    });
    // The tripwire, for the same reason the placeholder test above needs one:
    // `some(...)` is false for an empty list, so absence alone would also be
    // satisfied by a regression that stops returning anyone's connectors.
    // `source: 'bun-secrets'` keeps this row outside config-file reconciliation,
    // which deletes config-file rows with no matching TOML entry. That sync
    // early-returns when the config file is absent, and this test writes none,
    // so it is dormant here — the source is defence in depth against a future
    // test in this file that does write one.
    const ownConnector = await insertTestConnector(caller.id, {
      name: 'connector-owned-by-the-caller',
      provider: 'openai',
      source: 'bun-secrets',
    });

    const { app, restore } = createAuthenticatedApiTestApp(caller, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/connectors'));

    expect(response.status).toBe(200);

    const payload = (await response.json()) as ConnectorListPayload;
    expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);
    const connectorIds = payload.connectors.map((connector) => connector.id);
    expect(connectorIds).not.toContain(foreignConnector.id);
    expect(connectorIds).toContain(ownConnector.id);
  });
});

/**
 * Cursor is a deprecated provider. These pin the two halves of that: new setup
 * is refused by the endpoint rather than only hidden by the picker, and nothing
 * a user already has is taken away.
 */
describe('deprecated cursor connector routes', () => {
  beforeAll(() => ensureTestUsers(CURSOR_CONNECTOR_USER));

  afterEach(() => {
    restoreAuth?.();
    restoreAuth = null;
  });

  it('refuses to create a cursor connector through the API', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(CURSOR_CONNECTOR_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request('http://localhost/settings/connectors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'cursor-for-create',
          apiKey: 'cursor-live-create-key',
          source: 'config-file',
          provider: 'cursor',
        }),
      })
    );

    expect(response.status).toBe(410);

    const payload = (await response.json()) as ErrorPayload;
    expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
    expect(payload.code).toBe(ERROR_CODES.UNSUPPORTED);
    expect(payload.error).toContain('cursor');
    expect(payload.error).toContain('no longer run turns');
    expect(payload.error).not.toContain('keep working');
  });

  it('keeps an existing cursor connector visible with its stored secret', async () => {
    // Written straight to metadata: the endpoint that used to create these is
    // now closed, and the connector this deprecation must not disturb is one
    // that predates it.
    await upsertSecretMetadata({
      id: 'legacy-cursor-connector',
      name: 'legacy-cursor',
      provider: 'cursor',
      configured: true,
      source: 'config-file',
      maskedSuffix: '...key',
      updatedAt: Date.now(),
      lastValidatedAt: Date.now(),
      enabledModels: ['composer-2.5'],
      userId: CURSOR_CONNECTOR_USER.id,
      baseUrl: null,
    });

    const { app, restore } = createAuthenticatedApiTestApp(CURSOR_CONNECTOR_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/connectors'));
    expect(response.status).toBe(200);

    const payload = (await response.json()) as ConnectorListPayload;
    expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);
    const legacy = payload.connectors.find((connector) => connector.name === 'legacy-cursor');
    expect(legacy?.provider).toBe('cursor');
    expect(legacy?.configured).toBe(true);
    expect(legacy?.enabledModels).toEqual(['composer-2.5']);
  });

  it('keeps that connector’s models out of the catalog', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(CURSOR_CONNECTOR_USER, settingsRoutes);
    restoreAuth = restore;

    const catalogResponse = await app.handle(new Request('http://localhost/settings/models'));
    expect(catalogResponse.status).toBe(200);

    const catalog = (await catalogResponse.json()) as ModelCatalogPayload;
    for (const model of catalog.allModels) {
      expect(model.provider).not.toBe('cursor');
    }
    expect(catalog.textModels).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/*  Gemini aliases routes integration tests                           */
/* ------------------------------------------------------------------ */

describe('Gemini aliases API', () => {
  beforeAll(() => ensureTestUsers(TEST_USER));

  // Per test, not once per block: the global afterEach restores the real
  // `@google/genai` after every test (support/mocks/module-mocks.ts), which would
  // leave a `beforeAll` fake installed for the first test only.
  beforeEach(async () => {
    await mockModule('@google/genai/web', () => {
      return {
        GoogleGenAI: class {
          models = {
            list: () =>
              Promise.resolve({
                getPage: () =>
                  Promise.resolve([
                    {
                      name: 'models/gemini-2.0-flash',
                      displayName: 'Gemini 2.0 Flash',
                      supportedActions: ['generateContent'],
                    },
                  ]),
              }),
          };
        },
      };
    });
  });

  let restoreSecretStore: (() => void) | null = null;

  afterEach(() => {
    restoreSecretStore?.();
    restoreSecretStore = null;
  });

  /** Routes the OS secret store to memory, so these tests can read what a route stored. */
  function installInMemorySecretStore(): InMemorySecretStore {
    const secretStore = new InMemorySecretStore();
    const spies = [
      spyOn(bunSecretStore, 'getSecret').mockImplementation((s) => secretStore.getSecret(s)),
      spyOn(bunSecretStore, 'setSecret').mockImplementation((s, v) => secretStore.setSecret(s, v)),
      spyOn(bunSecretStore, 'deleteSecret').mockImplementation((s) => secretStore.deleteSecret(s)),
    ];
    restoreSecretStore = () => {
      for (const spy of spies) spy.mockRestore();
    };
    return secretStore;
  }

  /** Answers Gemini key validation with `status`; every other request is forwarded. */
  function fakeGeminiValidationFetch(status: number): typeof globalThis.fetch {
    const originalFetch = globalThis.fetch;
    return ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.hostname === 'generativelanguage.googleapis.com'
        ? Promise.resolve(new Response('{}', { status }))
        : originalFetch(input, init);
    }) as typeof globalThis.fetch;
  }

  function aliasRequest(path: string, method: string, body?: unknown): Request {
    return new Request(`http://localhost/settings/connectors/gemini${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const NEW_GEMINI_CONNECTOR = {
    name: 'Alias Connector',
    provider: 'gemini',
    apiKey: 'alias-key-1234',
    source: 'bun-secrets',
  };

  it('POST /settings/connectors/gemini stores a validated key and lists the connector', async () => {
    const secretStore = installInMemorySecretStore();
    const user = await insertTestUser();
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await withFetch(fakeGeminiValidationFetch(200), () =>
      app.handle(aliasRequest('', 'POST', NEW_GEMINI_CONNECTOR))
    );

    expect(response.status).toBe(200);
    const connector = (await response.json()) as ConnectorPayload;
    expect(Value.Check(ConnectorResponseSchema, connector)).toBe(true);
    expect(connector).toMatchObject({ name: 'Alias Connector', provider: 'gemini' });
    expect([...secretStore.store.entries()]).toEqual([
      [`mangostudio:gemini-api-key:${connector.id}`, 'alias-key-1234'],
    ]);

    const list = await app.handle(new Request('http://localhost/settings/secrets/gemini'));
    const { connectors } = (await list.json()) as ConnectorListPayload;
    expect(connectors.map(({ id }) => id)).toContain(connector.id);
  });

  it('POST /settings/connectors/gemini returns 422 and stores nothing for a rejected key', async () => {
    const secretStore = installInMemorySecretStore();
    const user = await insertTestUser();
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await withFetch(fakeGeminiValidationFetch(401), () =>
      app.handle(aliasRequest('', 'POST', NEW_GEMINI_CONNECTOR))
    );

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorPayload).code).toBe(ERROR_CODES.VALIDATION);
    expect(secretStore.store.size).toBe(0);
    expect(await listSecretMetadata('gemini', user.id)).toEqual([]);
  });

  it('GET /settings/secrets/gemini omits connectors of other providers', async () => {
    const user = await insertTestUser();
    const gemini = await insertTestConnector(user.id, {
      provider: 'gemini',
      source: 'bun-secrets',
    });
    const openai = await insertTestConnector(user.id, {
      provider: 'openai',
      source: 'bun-secrets',
    });
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/secrets/gemini'));

    const payload = (await response.json()) as ConnectorListPayload;
    expect(Value.Check(ConnectorStatusSchema, payload)).toBe(true);
    const connectorIds = payload.connectors.map(({ id }) => id);
    expect(connectorIds).toContain(gemini.id);
    expect(connectorIds).not.toContain(openai.id);
  });

  it('PUT /settings/connectors/gemini/:id/models updates models', async () => {
    const user = await insertTestUser();
    const connector = await insertTestConnector(user.id, {
      provider: 'gemini',
      source: 'bun-secrets',
    });
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      aliasRequest(`/${connector.id}/models`, 'PUT', { enabledModels: ['gemini-2.0-flash'] })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    const row = await getSecretMetadataById(connector.id, user.id);
    expect(row?.enabledModels).toBe(JSON.stringify(['gemini-2.0-flash']));
  });

  it('PUT /settings/connectors/gemini/:id/models returns 404 for a missing connector', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      aliasRequest('/missing-gemini-id/models', 'PUT', { enabledModels: ['gemini-2.0-flash'] })
    );

    expect(response.status).toBe(404);

    const payload = (await response.json()) as ErrorPayload;
    expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
    expect(payload).toEqual({ error: 'Connector not found.', code: ERROR_CODES.NOT_FOUND });
  });

  it('DELETE /settings/connectors/gemini/:id removes the connector and its key', async () => {
    const secretStore = installInMemorySecretStore();
    const user = await insertTestUser();
    const connector = await insertTestConnector(user.id, {
      provider: 'gemini',
      source: 'bun-secrets',
    });
    secretStore.store.set(`mangostudio:gemini-api-key:${connector.id}`, 'alias-key-1234');
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(aliasRequest(`/${connector.id}`, 'DELETE'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(secretStore.store.size).toBe(0);
    expect(await getSecretMetadataById(connector.id, user.id)).toBeNull();
  });

  it('DELETE /settings/connectors/gemini/:id succeeds for an unknown id', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(aliasRequest('/missing-gemini-id', 'DELETE'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  });

  it('refuses to update or delete a connector of another provider', async () => {
    const secretStore = installInMemorySecretStore();
    const user = await insertTestUser();
    const id = `compat-behind-gemini-alias-${user.id}`;
    await upsertSecretMetadata({
      id,
      name: 'compat-behind-gemini-alias',
      provider: 'openai-compatible',
      configured: true,
      source: 'bun-secrets',
      updatedAt: 1,
      enabledModels: ['llama-3'],
      userId: user.id,
      baseUrl: 'https://compat.example.com/v1',
    });
    const secretKey = `mangostudio:openai-compatible-api-key:${id}`;
    secretStore.store.set(secretKey, 'compat-key-1234');
    const before = await getSecretMetadataById(id, user.id);
    const { app, restore } = createAuthenticatedApiTestApp(user, settingsRoutes);
    restoreAuth = restore;

    const update = await app.handle(
      aliasRequest(`/${id}/models`, 'PUT', { enabledModels: ['gemini-2.0-flash'] })
    );
    const removal = await app.handle(aliasRequest(`/${id}`, 'DELETE'));

    // Neither the endpoint nor the stored key may change through this alias.
    expect(await getSecretMetadataById(id, user.id)).toEqual(before);
    expect(secretStore.store.get(secretKey)).toBe('compat-key-1234');
    for (const response of [update, removal]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: 'Connector not found.',
        code: ERROR_CODES.NOT_FOUND,
      });
    }
  });
});

const OPENAI_CONNECTOR_USER = {
  id: 'test-user-openai-connectors',
  name: 'OpenAI Test User',
  email: 'test-openai-connectors@mangostudio.test',
};

const OPENAI_LIST_USER = {
  id: 'test-user-openai-list',
  name: 'OpenAI List User',
  email: 'test-openai-list@mangostudio.test',
};

const COMPAT_LIST_USER = {
  id: 'test-user-compat-list',
  name: 'Compat List User',
  email: 'test-compat-list@mangostudio.test',
};

const DEEPSEEK_CONNECTOR_USER = {
  id: 'test-user-deepseek-connectors',
  name: 'DeepSeek Test User',
  email: 'test-deepseek-connectors@mangostudio.test',
};

/** Dedicated user for project/org scoped OpenAI tests. */
const OPENAI_PROJ_USER = {
  id: 'test-user-openai-proj',
  name: 'OpenAI Proj User',
  email: 'test-openai-proj@mangostudio.test',
};

/** Dedicated user for OpenAI auth-failure path tests. */
const OPENAI_FAIL_USER = {
  id: 'test-user-openai-fail',
  name: 'OpenAI Fail User',
  email: 'test-openai-fail@mangostudio.test',
};

describe('openai connector routes', () => {
  // This block's own identities only. `OPENAI_PROJ_USER` and
  // `OPENAI_FAIL_USER` used to be seeded here and consumed by the
  // project-scoped block below, which is exactly the dependency that broke.
  beforeAll(() =>
    ensureTestUsers(
      OPENAI_CONNECTOR_USER,
      OPENAI_LIST_USER,
      COMPAT_LIST_USER,
      DEEPSEEK_CONNECTOR_USER
    )
  );

  let originalOpenAIProvider: AIProvider;

  beforeEach(() => {
    // Save the real openai provider for restoration
    originalOpenAIProvider = getProvider('openai');
  });

  afterEach(() => {
    restoreAuth?.();
    restoreAuth = null;
    mock.restore();
    // Restore the real openai provider
    registerProvider(originalOpenAIProvider);
  });

  it('POST /settings/connectors with provider openai and no baseUrl returns 201', async () => {
    // The route calls validateOpenAIAuthContext which uses the OpenAI SDK internally.
    // Mock global fetch so the SDK model listing call returns 200.
    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      const { app, restore } = createAuthenticatedApiTestApp(OPENAI_CONNECTOR_USER, settingsRoutes);
      restoreAuth = restore;

      const response = await app.handle(
        new Request('http://localhost/settings/connectors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'my-openai-key',
            apiKey: 'sk-test-openai-key-1234',
            source: 'config-file',
            provider: 'openai',
          }),
        })
      );

      expect(response.status).toBe(200);

      const payload = (await response.json()) as ConnectorPayload;
      expect(Value.Check(ConnectorResponseSchema, payload)).toBe(true);
      expect(payload.provider).toBe('openai');
      expect(payload.baseUrl).toBeNull();
      expect(payload.configured).toBe(true);
    });
  });

  it('POST /settings/connectors with provider openai-compatible and no baseUrl returns 400', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(OPENAI_CONNECTOR_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request('http://localhost/settings/connectors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'compat-no-url',
          apiKey: 'sk-compat-test-key-5678',
          source: 'config-file',
          provider: 'openai-compatible',
        }),
      })
    );

    expect(response.status).toBe(400);

    const payload = (await response.json()) as ErrorPayload;
    expect(payload.error).toContain('baseUrl');
  });

  it('POST /settings/connectors with provider openai-compatible and valid baseUrl returns 201', async () => {
    const COMPAT_BASE_URL = 'https://openrouter.ai/api/v1';

    await allowAnyBaseUrl();
    await withFetch(
      makeModelsEndpointFetch(globalThis.fetch, `${COMPAT_BASE_URL}/models`),
      async () => {
        const { app, restore } = createAuthenticatedApiTestApp(
          OPENAI_CONNECTOR_USER,
          settingsRoutes
        );
        restoreAuth = restore;

        const response = await app.handle(
          new Request('http://localhost/settings/connectors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'openrouter-key',
              apiKey: 'sk-or-test-key-9999',
              source: 'config-file',
              provider: 'openai-compatible',
              baseUrl: COMPAT_BASE_URL,
            }),
          })
        );

        expect(response.status).toBe(200);

        const payload = (await response.json()) as ConnectorPayload;
        expect(Value.Check(ConnectorResponseSchema, payload)).toBe(true);
        expect(payload.provider).toBe('openai-compatible');
        expect(payload.baseUrl).toBe(COMPAT_BASE_URL);
        expect(payload.configured).toBe(true);
      }
    );
  });

  it('POST /settings/connectors with provider deepseek stores default baseUrl metadata', async () => {
    const realFetch = globalThis.fetch;
    // matches the fetch signature
    const deepseekModelsFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === 'https://api.deepseek.com/models') {
        expect(init?.headers).toMatchObject({ Authorization: 'Bearer sk-deepseek-test-key' });
        return new Response(JSON.stringify({ data: [{ id: 'deepseek-v4-flash' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;

    await withFetch(deepseekModelsFetch, async () => {
      const { app, restore } = createAuthenticatedApiTestApp(
        DEEPSEEK_CONNECTOR_USER,
        settingsRoutes
      );
      restoreAuth = restore;

      const response = await app.handle(
        new Request('http://localhost/settings/connectors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'deepseek-key',
            apiKey: 'sk-deepseek-test-key',
            source: 'config-file',
            provider: 'deepseek',
          }),
        })
      );

      expect(response.status).toBe(200);

      const payload = (await response.json()) as ConnectorPayload;
      expect(Value.Check(ConnectorResponseSchema, payload)).toBe(true);
      expect(payload.provider).toBe('deepseek');
      expect(payload.baseUrl).toBeNull();
      expect(payload.configured).toBe(true);
    });
  });

  it('GET /settings/connectors returns openai connector with baseUrl null', async () => {
    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      const { app, restore } = createAuthenticatedApiTestApp(OPENAI_LIST_USER, settingsRoutes);
      restoreAuth = restore;

      // Create connector
      const createResponse = await app.handle(
        new Request('http://localhost/settings/connectors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'openai-for-list',
            apiKey: 'sk-live-openai-list-aaaa',
            source: 'config-file',
            provider: 'openai',
          }),
        })
      );
      expect(createResponse.status).toBe(200);

      // List connectors
      const listResponse = await app.handle(new Request('http://localhost/settings/connectors'));

      expect(listResponse.status).toBe(200);

      const listPayload = (await listResponse.json()) as ConnectorListPayload;
      expect(Value.Check(ConnectorStatusSchema, listPayload)).toBe(true);

      const openaiConnector = listPayload.connectors.find(
        (c) => c.provider === 'openai' && c.name === 'openai-for-list'
      );

      expect(openaiConnector).toBeDefined();
      expect(openaiConnector?.baseUrl).toBeNull();
    });
  });

  it('GET /settings/connectors returns openai-compatible connector with correct baseUrl', async () => {
    const COMPAT_BASE_URL = 'https://api.deepseek.com/v1';

    await allowAnyBaseUrl();
    await withFetch(
      makeModelsEndpointFetch(globalThis.fetch, `${COMPAT_BASE_URL}/models`),
      async () => {
        const { app, restore } = createAuthenticatedApiTestApp(COMPAT_LIST_USER, settingsRoutes);
        restoreAuth = restore;

        // Create connector
        const createResponse = await app.handle(
          new Request('http://localhost/settings/connectors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'deepseek-for-list',
              apiKey: 'sk-live-compat-list-bbbb',
              source: 'config-file',
              provider: 'openai-compatible',
              baseUrl: COMPAT_BASE_URL,
            }),
          })
        );
        expect(createResponse.status).toBe(200);

        // List connectors
        const listResponse = await app.handle(new Request('http://localhost/settings/connectors'));

        expect(listResponse.status).toBe(200);

        const listPayload = (await listResponse.json()) as ConnectorListPayload;
        expect(Value.Check(ConnectorStatusSchema, listPayload)).toBe(true);

        const compatConnector = listPayload.connectors.find(
          (c) => c.provider === 'openai-compatible' && c.name === 'deepseek-for-list'
        );

        expect(compatConnector).toBeDefined();
        expect(compatConnector?.baseUrl).toBe(COMPAT_BASE_URL);
      }
    );
  });

  it('PUT /settings/connectors/:id/models updates a shared OpenAI connector loaded from config-file', async () => {
    const connectorId = 'shared-openai-config-connector';

    await upsertSecretMetadata({
      id: connectorId,
      name: 'shared-openai-config',
      provider: 'openai',
      configured: true,
      source: 'config-file',
      maskedSuffix: '****...1234',
      updatedAt: Date.now(),
      enabledModels: [],
      userId: null,
      organizationId: null,
      projectId: null,
    });

    const { app, restore } = createAuthenticatedApiTestApp(OPENAI_LIST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request(`http://localhost/settings/connectors/${connectorId}/models`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledModels: ['gpt-4o'] }),
      })
    );

    expect(response.status).toBe(200);

    const payload = (await response.json()) as SuccessPayload;
    expect(payload).toEqual({ success: true });

    const db = getDb();
    const row = await db
      .selectFrom('secret_metadata')
      .selectAll()
      .where('id', '=', connectorId)
      .executeTakeFirst();

    expect(row).toBeDefined();
    expect(row?.userId).toBeNull();
    expect(row?.enabledModels).toBe(JSON.stringify(['gpt-4o']));
  });

  it('PUT /settings/connectors/:id/models returns 404 for a missing connector', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(OPENAI_LIST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request('http://localhost/settings/connectors/missing-openai-id/models', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledModels: ['gpt-4o'] }),
      })
    );

    expect(response.status).toBe(404);

    const payload = (await response.json()) as ErrorPayload;
    expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
    expect(payload).toEqual({ error: 'Connector not found.', code: ERROR_CODES.NOT_FOUND });
  });
});

/* ------------------------------------------------------------------ */
/*  OpenAI project/org-scoped auth context integration tests           */
/* ------------------------------------------------------------------ */

describe('openai project-scoped connector routes', () => {
  // Both identities used to be seeded by the `openai connector routes` block
  // above, which never authenticates as either. `beforeAll` runs per
  // `describe`, so this block only passed while the runner happened to schedule
  // the other one first — under `--randomize` it does not, and every route here
  // that persists a connector failed the `secret_metadata` foreign key and
  // answered 500. Seeding what this block actually uses removes the ordering
  // assumption rather than pinning an order.
  beforeAll(() => ensureTestUsers(OPENAI_PROJ_USER, OPENAI_FAIL_USER));

  let originalOpenAIProvider: AIProvider;

  beforeEach(() => {
    originalOpenAIProvider = getProvider('openai');
  });

  afterEach(() => {
    restoreAuth?.();
    restoreAuth = null;
    mock.restore();
    registerProvider(originalOpenAIProvider);
  });

  it('POST /settings/connectors stores organizationId and projectId nullably', async () => {
    // The route calls validateOpenAIAuthContext directly via the SDK.
    // Mock fetch to return a 200 so validation passes without real API calls.
    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      const { app, restore } = createAuthenticatedApiTestApp(OPENAI_PROJ_USER, settingsRoutes);
      restoreAuth = restore;

      const response = await app.handle(
        new Request('http://localhost/settings/connectors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'openai-proj-key',
            apiKey: 'sk-proj-test-key-aaaa',
            source: 'config-file',
            provider: 'openai',
            organizationId: 'org-testorg999',
            projectId: 'proj_testproj888',
          }),
        })
      );

      expect(response.status).toBe(200);

      const payload = (await response.json()) as ConnectorPayload;
      expect(Value.Check(ConnectorResponseSchema, payload)).toBe(true);
      expect(payload.provider).toBe('openai');
      expect(payload.configured).toBe(true);
      expect(payload.baseUrl).toBeNull();

      // Verify the org/project fields were persisted in the DB
      const db = getDb();
      const row = await db
        .selectFrom('secret_metadata')
        .selectAll()
        .where('id', '=', payload.id)
        .executeTakeFirst();

      expect(row).toBeDefined();
      expect(row?.organizationId).toBe('org-testorg999');
      expect(row?.projectId).toBe('proj_testproj888');
    });
  });

  it('POST /settings/connectors with omitted org/project stores null', async () => {
    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      const { app, restore } = createAuthenticatedApiTestApp(OPENAI_PROJ_USER, settingsRoutes);
      restoreAuth = restore;

      const response = await app.handle(
        new Request('http://localhost/settings/connectors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'openai-key-no-org',
            apiKey: 'sk-no-org-test-key-bbbb',
            source: 'config-file',
            provider: 'openai',
          }),
        })
      );

      expect(response.status).toBe(200);

      const payload = (await response.json()) as ConnectorPayload;
      const db = getDb();
      const row = await db
        .selectFrom('secret_metadata')
        .selectAll()
        .where('id', '=', payload.id)
        .executeTakeFirst();

      expect(row).toBeDefined();
      expect(row?.organizationId).toBeNull();
      expect(row?.projectId).toBeNull();
    });
  });

  it('PUT /settings/connectors/:id/models preserves organizationId and projectId for OpenAI connectors', async () => {
    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      const { app, restore } = createAuthenticatedApiTestApp(OPENAI_PROJ_USER, settingsRoutes);
      restoreAuth = restore;

      const createResponse = await app.handle(
        new Request('http://localhost/settings/connectors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'openai-proj-model-update',
            apiKey: 'sk-proj-model-update-key',
            source: 'config-file',
            provider: 'openai',
            organizationId: 'org-testorg999',
            projectId: 'proj_testproj888',
          }),
        })
      );

      expect(createResponse.status).toBe(200);

      const created = (await createResponse.json()) as ConnectorPayload;

      const updateResponse = await app.handle(
        new Request(`http://localhost/settings/connectors/${created.id}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabledModels: ['gpt-4o'] }),
        })
      );

      expect(updateResponse.status).toBe(200);

      const db = getDb();
      const row = await db
        .selectFrom('secret_metadata')
        .selectAll()
        .where('id', '=', created.id)
        .executeTakeFirst();

      expect(row).toBeDefined();
      expect(row?.organizationId).toBe('org-testorg999');
      expect(row?.projectId).toBe('proj_testproj888');
      expect(row?.enabledModels).toBe(JSON.stringify(['gpt-4o']));
    });
  });

  it('POST /settings/connectors returns 401 when OpenAI rejects credentials', async () => {
    // Stub validateOpenAIAuthContext at the module level so the route sees it.
    await mockModule('../../../src/services/providers/openai/index', () => ({
      validateOpenAIAuthContext: () =>
        Promise.reject(
          new OpenAIAuthError(
            'OpenAI API key is invalid or expired. Verify your key and try again.',
            401
          )
        ),
      OpenAIAuthError,
      OpenAIConfigError,
    }));

    const { app, restore } = createAuthenticatedApiTestApp(OPENAI_FAIL_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request('http://localhost/settings/connectors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'bad-openai-key',
          apiKey: 'sk-bad-key-cccc',
          source: 'config-file',
          provider: 'openai',
        }),
      })
    );

    expect(response.status).toBe(401);

    const payload = (await response.json()) as ErrorPayload;
    expect(payload.error).toContain('invalid or expired');
  });

  it('POST /settings/connectors returns 403 when OpenAI denies org/project access', async () => {
    await mockModule('../../../src/services/providers/openai/index', () => ({
      validateOpenAIAuthContext: () =>
        Promise.reject(
          new OpenAIAuthError(
            'OpenAI access denied. Check that your organization ID, project ID, and key permissions are correct.',
            403
          )
        ),
      OpenAIAuthError,
      OpenAIConfigError,
    }));

    const { app, restore } = createAuthenticatedApiTestApp(OPENAI_FAIL_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      new Request('http://localhost/settings/connectors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'forbidden-openai-key',
          apiKey: 'sk-forbidden-key-dddd',
          source: 'config-file',
          provider: 'openai',
          organizationId: 'org-wrongorg',
        }),
      })
    );

    expect(response.status).toBe(403);

    const payload = (await response.json()) as ErrorPayload;
    expect(payload.error).toContain('organization ID');
  });
});
