/**
 * A server's address and its credential change together: whatever the keychain does, and
 * wherever the hub dies, a credential is only ever sent to the address it was saved with.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import type { McpServer, McpServerListResponse } from '@mangostudio/shared/mcp';

import { getDb } from '../../../../src/db/database';
import { mcpServerRoutes } from '../../../../src/modules/mcp-servers/http/mcp-server-routes';
import {
  closeAllMcpClients,
  disposeMcpServer,
} from '../../../../src/services/mcp/connection-manager';
import { insertTestUser } from '../../../support/factories';
import { createAuthenticatedApiTestApp } from '../../../support/harness/create-api-test-app';
import { jsonRequest } from '../../../support/harness/json-request';
import { useAppSecretStore } from '../../../support/mocks/app-secret-store';

const OLD = 'Bearer old-credential';
const NEW = 'Bearer new-credential';
/** Long enough for every step before a keychain call that never answers. */
const CRASH_SETTLE_MS = 200;

const keychain = useAppSecretStore();
let userSequence = 0;
let user: { id: string; name: string; email: string };
let app: ReturnType<typeof createAuthenticatedApiTestApp>['app'];
let restoreAuth: () => void;
let recorder: CredentialRecorder;
let warnings: ReturnType<typeof spyOn>;

/** An MCP address that refuses every request and keeps the credential it came with. */
class CredentialRecorder {
  readonly received: string[] = [];
  readonly #server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      this.received.push(
        `${new URL(request.url).pathname} ${request.headers.get('authorization') ?? 'none'}`
      );
      return new Response('refused', { status: 500 });
    },
  });

  url(path: string): string {
    return `http://127.0.0.1:${this.#server.port}${path}`;
  }

  stop(): Promise<void> {
    return this.#server.stop(true);
  }
}

beforeEach(async () => {
  userSequence += 1;
  const id = `mcp-save-user-${userSequence}`;
  user = { id, name: 'MCP Save', email: `${id}@mangostudio.test` };
  await insertTestUser({ id });
  const harness = createAuthenticatedApiTestApp(user, mcpServerRoutes);
  app = harness.app;
  restoreAuth = harness.restore;
  recorder = new CredentialRecorder();
  warnings = spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  warnings.mockRestore();
  await closeAllMcpClients();
  await recorder.stop();
  restoreAuth();
});

async function addHttpServer(overrides: Record<string, unknown> = {}): Promise<McpServer> {
  const response = await app.handle(
    jsonRequest('/mcp/servers', 'POST', {
      name: 'Docs',
      slug: 'docs',
      transport: 'http',
      url: recorder.url('/old'),
      headers: { Authorization: OLD },
      ...overrides,
    })
  );
  expect(response.status).toBe(201);
  return (await response.json()) as McpServer;
}

function save(server: McpServer, body: Record<string, unknown>): Promise<Response> {
  return Promise.resolve(
    app.handle(
      jsonRequest(`/mcp/servers/${server.id}`, 'PUT', body, { 'if-match': server.revision })
    )
  );
}

async function storedServer(id: string): Promise<McpServer | undefined> {
  const response = await app.handle(jsonRequest('/mcp/servers', 'GET'));
  return ((await response.json()) as McpServerListResponse).servers.find(
    (server) => server.id === id
  );
}

/** What the address got from the next connection, without repeats. */
async function sentOnTest(id: string): Promise<string[]> {
  await disposeMcpServer(user.id, id);
  recorder.received.length = 0;
  await app.handle(jsonRequest(`/mcp/servers/${id}/test`, 'POST'));
  return [...new Set(recorder.received)];
}

/** The `Authorization` value of every entry in the keychain. */
function storedCredentials(): unknown[] {
  return [...keychain().store.values()].map(
    (bundle) => (JSON.parse(bundle) as Record<string, unknown>).Authorization
  );
}

const newAddress = () => ({
  transport: 'http',
  url: recorder.url('/new'),
  headers: { Authorization: NEW },
});

describe('saving an MCP server with a new address and credential', () => {
  it('changes nothing when the keychain refuses the credential', async () => {
    const server = await addHttpServer();
    keychain().refusesWrites = true;

    const refused = await save(server, newAddress());

    expect(await sentOnTest(server.id)).toEqual([`/old ${OLD}`]);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      code: 'SECRET_NOT_STORED',
      error: expect.stringContaining('The server was not saved'),
    });
    expect(await storedServer(server.id)).toMatchObject({
      url: recorder.url('/old'),
      revision: server.revision,
    });

    // The same form can be sent again once the keychain answers.
    keychain().refusesWrites = false;
    expect((await save(server, newAddress())).status).toBe(200);
    expect(await sentOnTest(server.id)).toEqual([`/new ${NEW}`]);
  });

  it.each([
    {
      when: 'before the new credential is stored',
      method: 'setSecret',
      stored: false,
      sent: `/old ${OLD}`,
    },
    { when: 'right after it is stored', method: 'setSecret', stored: true, sent: `/old ${OLD}` },
    {
      when: 'before the old one is removed',
      method: 'deleteSecret',
      stored: false,
      sent: `/new ${NEW}`,
    },
  ] as const)(
    'keeps the pair together when the hub dies $when',
    async ({ method, stored, sent }) => {
      const server = await addHttpServer();
      const fake = keychain();
      // A call that never returns: nothing after it runs, as in a process that is gone.
      const original = fake[method].bind(fake) as (...args: unknown[]) => Promise<unknown>;
      const dead = async (...args: unknown[]): Promise<never> => {
        if (stored) await original(...args);
        return await new Promise<never>(() => undefined);
      };
      Object.assign(fake, { [method]: dead });

      void save(server, newAddress());
      await Bun.sleep(CRASH_SETTLE_MS);
      Object.assign(fake, { [method]: original });

      expect(await sentOnTest(server.id)).toEqual([sent]);
    }
  );

  it('keeps the credential of the save that won', async () => {
    const server = await addHttpServer();

    const answers = await Promise.all([
      save(server, newAddress()),
      save(server, {
        ...newAddress(),
        url: recorder.url('/lost'),
        headers: { Authorization: 'x' },
      }),
    ]);

    expect(answers.map(({ status }) => status)).toEqual([200, 409]);
    expect(await sentOnTest(server.id)).toEqual([`/new ${NEW}`]);
    expect([...keychain().store.values()]).toEqual([JSON.stringify({ Authorization: NEW })]);
  });

  it('keeps the credential when the row cannot be written', async () => {
    await addHttpServer({ slug: 'taken' });
    const server = await addHttpServer();

    const refused = await save(server, { ...newAddress(), slug: 'taken' });

    expect(refused.status).toBe(409);
    expect(await sentOnTest(server.id)).toEqual([`/old ${OLD}`]);
    expect(storedCredentials(), 'expected only the two old credentials').toEqual([OLD, OLD]);
  });

  it('removes the new credential when another process changed the row first', async () => {
    const server = await addHttpServer();
    const fake = keychain();
    const store = fake.setSecret.bind(fake);
    // The row changes while the new credential is being stored, after the revision was read.
    fake.setSecret = async (...args) => {
      await store(...args);
      await getDb()
        .updateTable('mcp_servers')
        .set({ name: 'Renamed', updatedAt: server.updatedAt + 1 })
        .where('id', '=', server.id)
        .execute();
    };

    const refused = await save(server, newAddress());

    expect(refused.status).toBe(409);
    expect(await storedServer(server.id)).toMatchObject({ name: 'Renamed' });
    expect(storedCredentials(), 'expected only the old credential').toEqual([OLD]);
  });

  it('removes the credential of a new server that was not added', async () => {
    await addHttpServer({ slug: 'taken' });

    const refused = await app.handle(
      jsonRequest('/mcp/servers', 'POST', { ...newAddress(), name: 'Docs 2', slug: 'taken' })
    );

    expect(refused.status).toBe(409);
    expect(storedCredentials(), 'expected only the credential of the first server').toEqual([OLD]);
  });

  it('stops sending a credential the keychain would not give up', async () => {
    const server = await addHttpServer();
    keychain().refusesRemovals = true;

    const cleared = await save(server, { url: recorder.url('/new'), headers: {} });

    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as McpServer).headerNames).toEqual([]);
    expect(await sentOnTest(server.id)).toEqual(['/new none']);
  });
});

describe('a hub without a keychain', () => {
  beforeEach(() => {
    keychain().available = false;
  });

  it('adds, edits, switches and deletes servers that need no secret', async () => {
    const server = await addHttpServer({ headers: {} });

    const moved = await save(server, { url: recorder.url('/new'), headers: {} });
    expect(moved.status).toBe(200);
    expect(await sentOnTest(server.id)).toEqual(['/new none']);

    const switched = await save((await moved.json()) as McpServer, {
      transport: 'stdio',
      command: 'bun',
    });
    expect(switched.status).toBe(200);
    const removed = await app.handle(jsonRequest(`/mcp/servers/${server.id}`, 'DELETE'));
    expect(removed.status).toBe(200);
  });

  it('refuses a new server that has one, in words, and keeps nothing of it', async () => {
    const response = await app.handle(
      jsonRequest('/mcp/servers', 'POST', {
        name: 'Docs',
        slug: 'docs',
        transport: 'http',
        url: recorder.url('/old'),
        headers: { Authorization: OLD },
      })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'SECRET_NOT_STORED' });
    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    expect(((await list.json()) as McpServerListResponse).servers).toEqual([]);
  });
});
