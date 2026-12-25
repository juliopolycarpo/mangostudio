/**
 * Deleting an entry whose credential the keychain keeps: the entry goes, and the answer names
 * what is left and where, for every kind of entry that has one.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { RemovalResponseSchema } from '@mangostudio/shared/secrets';
import { Elysia } from 'elysia';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { environmentService } from '../../../src/modules/environments/application/environment-service';
import { createEnvironmentEntityRoutes } from '../../../src/modules/environments/http/environment-entity-routes';
import { mcpServerRoutes } from '../../../src/modules/mcp-servers/http/mcp-server-routes';
import { settingsRoutes } from '../../../src/routes/settings';
import { insertTestConnector, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { useAppSecretStore } from '../../support/mocks/app-secret-store';

const keychain = useAppSecretStore();
const routes = new Elysia()
  .use(mcpServerRoutes)
  .use(settingsRoutes)
  .use(createEnvironmentEntityRoutes(environmentService));

let userId: string;
let app: ReturnType<typeof createAuthenticatedApiTestApp>['app'];
let restoreAuth: () => void;
let warnings: ReturnType<typeof spyOn>;

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
  const harness = createAuthenticatedApiTestApp(user, routes);
  app = harness.app;
  restoreAuth = harness.restore;
  warnings = spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warnings.mockRestore();
  restoreAuth();
});

interface AddedEntry {
  readonly path: string;
  /** The keychain name of its credential. */
  readonly secret: string;
}

async function post(path: string, body: Record<string, unknown>): Promise<{ id: string }> {
  const response = await app.handle(jsonRequest(path, 'POST', body));
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string };
}

const mcpBody = {
  name: 'Docs',
  slug: 'docs',
  transport: 'http',
  url: 'https://docs.example.test/mcp',
};

async function addMcpServer(headers: Record<string, string>): Promise<AddedEntry> {
  const { id } = await post('/mcp/servers', { ...mcpBody, headers });
  return { path: `/mcp/servers/${id}`, secret: `mcp-headers:${id}` };
}

async function addConnector(provider: 'openai' | 'chatgpt'): Promise<AddedEntry> {
  const { id } = await insertTestConnector(userId, { name: 'work', provider });
  await getDb()
    .updateTable('secret_metadata')
    .set({ source: 'bun-secrets' })
    .where('id', '=', id)
    .execute();
  const secret = `${provider}-api-key:${id}`;
  await keychain().setSecret({ service: 'mangostudio', name: secret }, 'sk-live');
  return { path: `/settings/connectors/${id}`, secret };
}

const environmentBody = {
  id: 'lan-box',
  name: 'LAN box',
  transportKind: 'http',
  config: { baseUrl: 'https://box.example.test' },
};

async function addEnvironment(): Promise<AddedEntry> {
  await post('/environments', { ...environmentBody, token: 'runtime-token-of-the-box' });
  return { path: '/environments/lan-box', secret: `runtime-token:${userId}:lan-box` };
}

const KINDS = [
  ['an MCP server', () => addMcpServer({ Authorization: 'Bearer secret' })],
  ['a connector', () => addConnector('openai')],
  ['a ChatGPT connector', () => addConnector('chatgpt')],
  ['a Direct URL environment', addEnvironment],
] as const;

async function remove(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.handle(jsonRequest(path, 'DELETE'));
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe.each(KINDS)('deleting %s', (_kind, add) => {
  it('names the credential a refusing keychain keeps', async () => {
    const { path, secret } = await add();
    keychain().refusesRemovals = true;

    const { status, body } = await remove(path);

    expect({ status, secretsLeft: body.secretsLeft }).toEqual({
      status: 200,
      secretsLeft: { place: 'keychain', entries: [secret] },
    });
    expect(keychain().store.has(`mangostudio:${secret}`)).toBe(true);
    expect((await remove(path)).status).toBe(404);
  });

  it('names it when the keychain does not answer', async () => {
    const { path, secret } = await add();
    keychain().available = false;

    expect(await remove(path)).toMatchObject({
      status: 200,
      body: { secretsLeft: { place: 'keychain', entries: [secret] } },
    });
  });

  it('says nothing when the credential went too', async () => {
    const { path } = await add();

    const { status, body } = await remove(path);

    expect({ status, secretsLeft: body.secretsLeft }).toEqual({
      status: 200,
      secretsLeft: undefined,
    });
    expect(keychain().store.size).toBe(0);
  });
});

describe('a hub without a keychain', () => {
  it('deletes a server that never had a credential without a word', async () => {
    keychain().available = false;
    const { path } = await addMcpServer({});

    expect(await remove(path)).toEqual({ status: 200, body: { ok: true } });
  });
});

describe('an environment id that is used again', () => {
  it('never gets the token its predecessor left', async () => {
    const { path, secret } = await addEnvironment();
    keychain().refusesRemovals = true;
    const removed = await remove(path);
    expect(Value.Check(RemovalResponseSchema, removed.body)).toBe(true);

    const elsewhere = { ...environmentBody, config: { baseUrl: 'https://other.example.test' } };
    const refused = await app.handle(jsonRequest('/environments', 'POST', elsewhere));

    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining('still holds the token of an earlier environment'),
    });
    expect((await remove(path)).status).toBe(404);

    keychain().refusesRemovals = false;
    expect((await app.handle(jsonRequest('/environments', 'POST', elsewhere))).status).toBe(201);
    expect(keychain().store.has(`mangostudio:${secret}`)).toBe(false);
  });
});

describe('replacing a server by an import', () => {
  it('names the credential of the replaced one', async () => {
    const { secret } = await addMcpServer({ Authorization: 'Bearer secret' });
    keychain().refusesRemovals = true;
    const json = JSON.stringify({ mcpServers: { docs: { url: 'https://new.example.test/mcp' } } });
    const previewed = await app.handle(
      jsonRequest('/mcp/servers/portability/import/preview', 'POST', { json })
    );
    const preview = (await previewed.json()) as {
      previewToken: string;
      entries: Array<{ key: string; candidates: Array<{ serverId: string }> }>;
    };

    const applied = await app.handle(
      jsonRequest('/mcp/servers/portability/import/apply', 'POST', {
        json,
        previewToken: preview.previewToken,
        decisions: preview.entries.map(({ key }) => ({
          key,
          decision: 'replace',
          targetServerId: secret.replace('mcp-headers:', ''),
        })),
      })
    );

    expect(await applied.json()).toMatchObject({
      replaced: 1,
      secretsLeft: { place: 'keychain', entries: [secret] },
    });
  });
});
