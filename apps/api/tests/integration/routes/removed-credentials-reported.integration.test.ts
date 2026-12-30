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
import { testKeychain } from '../../support/mocks/app-secret-store';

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
  await testKeychain().setSecret({ service: 'mangostudio', name: secret }, 'sk-live');
  return { path: `/settings/connectors/${id}`, secret };
}

const environmentBody = {
  id: 'lan-box',
  name: 'LAN box',
  transportKind: 'http',
  config: { baseUrl: 'https://box.example.test' },
};

async function addEnvironment(
  credential: { readonly token?: string } = { token: 'runtime-token-of-the-box' }
): Promise<AddedEntry> {
  await post('/environments', { ...environmentBody, ...credential });
  return { path: '/environments/lan-box', secret: `runtime-token:${userId}:lan-box` };
}

/** A stdio server without a credential, in the slot migration 078 gave every row it found. */
async function addServerFromBefore078(): Promise<AddedEntry> {
  const { id } = await post('/mcp/servers', {
    name: 'Files',
    slug: 'files',
    transport: 'stdio',
    command: 'bun',
  });
  await getDb()
    .updateTable('mcp_servers')
    .set({ secretSlot: 'primary' })
    .where('id', '=', id)
    .execute();
  return { path: `/mcp/servers/${id}`, secret: `mcp-env:${id}` };
}

const KINDS = [
  ['an MCP server', () => addMcpServer({ Authorization: 'Bearer secret' })],
  ['a connector', () => addConnector('openai')],
  ['a ChatGPT connector', () => addConnector('chatgpt')],
  ['a Direct URL environment', () => addEnvironment()],
] as const;

async function remove(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.handle(jsonRequest(path, 'DELETE'));
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe.each(KINDS)('deleting %s', (_kind, add) => {
  it('names the credential a refusing keychain keeps', async () => {
    const { path, secret } = await add();
    testKeychain().refusesRemovals = true;

    const { status, body } = await remove(path);

    expect({ status, secretsLeft: body.secretsLeft }).toEqual({
      status: 200,
      secretsLeft: { place: 'keychain', entries: [secret] },
    });
    expect(testKeychain().store.has(`mangostudio:${secret}`)).toBe(true);
    expect((await remove(path)).status).toBe(404);
  });

  it('names it when the keychain does not answer', async () => {
    const { path, secret } = await add();
    testKeychain().available = false;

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
    expect(testKeychain().store.size).toBe(0);
  });
});

describe('a hub without a keychain', () => {
  it('deletes a server that never had a credential without a word', async () => {
    testKeychain().available = false;
    const { path } = await addMcpServer({});

    expect(await remove(path)).toEqual({ status: 200, body: { ok: true } });
  });

  it.each([
    ['a server from before the hub recorded which ones have a credential', addServerFromBefore078],
    ['an environment added without a token', () => addEnvironment({})],
  ])('does not claim that a credential of %s is left', async (_what, add) => {
    testKeychain().available = false;
    const { path, secret } = await add();

    const { status, body } = await remove(path);

    expect({ status, secretsLeft: body.secretsLeft }).toEqual({
      status: 200,
      secretsLeft: { place: 'keychain', entries: [secret], unconfirmed: true },
    });
  });

  it('says nothing of either when the keychain answers that there is none', async () => {
    const added = [await addServerFromBefore078(), await addEnvironment({})];
    testKeychain().refusesRemovals = true;

    for (const { path } of added) {
      expect((await remove(path)).body).not.toHaveProperty('secretsLeft');
    }
  });
});

describe('an environment id that is used again', () => {
  it('never gets the token its predecessor left', async () => {
    const { path, secret } = await addEnvironment();
    testKeychain().refusesRemovals = true;
    const removed = await remove(path);
    expect(Value.Check(RemovalResponseSchema, removed.body)).toBe(true);

    const elsewhere = { ...environmentBody, config: { baseUrl: 'https://other.example.test' } };
    const refused = await app.handle(jsonRequest('/environments', 'POST', elsewhere));

    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      error: expect.stringContaining('still holds the token of an earlier environment'),
    });
    expect((await remove(path)).status).toBe(404);

    testKeychain().refusesRemovals = false;
    expect((await app.handle(jsonRequest('/environments', 'POST', elsewhere))).status).toBe(201);
    expect(testKeychain().store.has(`mangostudio:${secret}`)).toBe(false);
  });
});

describe('replacing a server by an import', () => {
  /** Imports one server for each slug, in place of the server that has it. */
  async function importOver(replaced: Readonly<Record<string, AddedEntry>>): Promise<unknown> {
    const slugs = Object.keys(replaced);
    const json = JSON.stringify({
      mcpServers: Object.fromEntries(
        slugs.map((slug) => [slug, { url: 'https://new.example.test/mcp' }])
      ),
    });
    const previewed = await app.handle(
      jsonRequest('/mcp/servers/portability/import/preview', 'POST', { json })
    );
    const { previewToken } = (await previewed.json()) as { previewToken: string };
    const applied = await app.handle(
      jsonRequest('/mcp/servers/portability/import/apply', 'POST', {
        json,
        previewToken,
        decisions: slugs.map((slug) => ({
          key: slug,
          decision: 'replace',
          targetServerId: replaced[slug]?.path.replace('/mcp/servers/', ''),
        })),
      })
    );
    return await applied.json();
  }

  it('names the credential of the replaced one', async () => {
    const docs = await addMcpServer({ Authorization: 'Bearer secret' });
    testKeychain().refusesRemovals = true;

    expect(await importOver({ docs })).toMatchObject({
      replaced: 1,
      secretsLeft: { place: 'keychain', entries: [docs.secret] },
    });
  });

  it('claims nothing about the list when one of several could not be checked', async () => {
    const files = await addServerFromBefore078();
    const docs = await addMcpServer({ Authorization: 'Bearer old' });
    // An edit moves the credential to the spare entry, so the hub knows that there is one.
    const edit = { headers: { Authorization: 'Bearer new' } };
    expect((await app.handle(jsonRequest(docs.path, 'PUT', edit))).status).toBe(200);
    testKeychain().available = false;

    expect(await importOver({ files, docs })).toMatchObject({
      replaced: 2,
      secretsLeft: { entries: [files.secret, `${docs.secret}:spare`], unconfirmed: true },
    });
  });
});
