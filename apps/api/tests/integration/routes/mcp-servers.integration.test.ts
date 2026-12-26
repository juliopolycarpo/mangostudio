import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';
import {
  type McpServer,
  type McpServerListResponse,
  McpServerSchema,
  type McpServerToolsResponse,
  McpServerToolsResponseSchema,
  type TestMcpServerResponse,
  TestMcpServerResponseSchema,
} from '@mangostudio/shared/mcp';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { loadConfigForTest } from '../../../src/lib/config';
import {
  readFromServerRow,
  requireMcpServerRow,
} from '../../../src/modules/mcp-servers/application/mcp-server-service';
import { mcpServerRoutes } from '../../../src/modules/mcp-servers/http/mcp-server-routes';
import { upsertToolSettings } from '../../../src/modules/tool-settings/infrastructure/tool-settings-repository';
import { apiKeyGuard } from '../../../src/plugins/api-key-guard';
import { closeAllMcpClients } from '../../../src/services/mcp/connection-manager';
import { createUsableApiKey } from '../../support/api-key-fixture';
import { insertTestUser } from '../../support/factories';
import { startSilentMcpHttpEndpoint } from '../../support/fixtures/mcp/silent-mcp-http-endpoint';
import {
  createApiTestApp,
  createAuthenticatedApiTestApp,
} from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

// The in-memory database is shared by every test in this process, so each
// test gets fresh user ids to keep its server list and slug space isolated.
let userSeq = 0;
let testUser: { id: string; name: string; email: string };
let otherUser: { id: string; name: string; email: string };

const FIXTURE_PATH = join(import.meta.dir, '../../support/fixtures/mcp/echo-stdio-server.ts');

let secretDir: string;
let restoreAuth: (() => void) | null = null;

function stdioBody(slug: string, overrides: Record<string, unknown> = {}) {
  return {
    name: `Server ${slug}`,
    slug,
    transport: 'stdio',
    command: 'bun',
    args: ['server.ts'],
    env: { MCP_FLAG: 'on' },
    ...overrides,
  };
}

beforeEach(() => {
  userSeq += 1;
  testUser = {
    id: `mcp-routes-user-${userSeq}`,
    name: 'MCP Routes User',
    email: `mcp-routes-${userSeq}@mangostudio.test`,
  };
  otherUser = {
    id: `mcp-routes-other-user-${userSeq}`,
    name: 'Other MCP Routes User',
    email: `other-mcp-routes-${userSeq}@mangostudio.test`,
  };
  secretDir = mkdtempSync(join(tmpdir(), 'mango-mcp-routes-secrets-'));
  // Mirror the preload's base test config; overriding only `secretStore` would
  // reset the auth secret and break `getAuth()` inside the routes under test.
  loadConfigForTest({
    auth: { secret: 'test-secret-at-least-32-characters-long', url: 'http://localhost:3001' },
    database: { path: ':memory:' },
    secretStore: { unsafeFileFallbackDir: secretDir },
  });
});

afterEach(async () => {
  restoreAuth?.();
  restoreAuth = null;
  await closeAllMcpClients();
  removeFixtureDirSync({ role: 'mcp-servers', path: secretDir });
});

function authedApp(user?: { id: string; name: string; email: string }) {
  // Restore the previous session patch before installing the next one —
  // the patches nest, and restoring afterwards would undo the new one.
  restoreAuth?.();
  const { app, restore } = createAuthenticatedApiTestApp(user ?? testUser, mcpServerRoutes);
  restoreAuth = restore;
  return app;
}

describe('mcp server routes', () => {
  it('rejects unauthenticated requests', async () => {
    const app = createApiTestApp(mcpServerRoutes);

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    const create = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));

    expect(list.status).toBe(401);
    expect(create.status).toBe(401);
  });

  it('creates a stdio server and lists it with last-known status', async () => {
    const app = authedApp();

    const created = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));
    const payload = (await created.json()) as McpServer;

    expect(created.status).toBe(201);
    expect(Value.Check(McpServerSchema, payload)).toBe(true);
    expect(payload).toMatchObject({
      name: 'Server github',
      slug: 'github',
      transport: 'stdio',
      command: 'bun',
      args: ['server.ts'],
      env: { MCP_FLAG: 'on' },
      secretEnvNames: [],
      url: null,
      headerNames: [],
      enabled: true,
      timeoutMs: null,
      status: 'disconnected',
    });

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    const listPayload = (await list.json()) as McpServerListResponse;
    expect(listPayload.servers).toHaveLength(1);
    expect(listPayload.servers[0]?.id).toBe(payload.id);
  });

  it('refuses the older of two edits and keeps what the other tab saved', async () => {
    const app = authedApp();
    const opened = (await (
      await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')))
    ).json()) as McpServer;
    const save = (body: Record<string, unknown>, revision: string) =>
      app.handle(jsonRequest(`/mcp/servers/${opened.id}`, 'PUT', body, { 'if-match': revision }));

    const first = await save({ command: 'bunx', timeoutMs: null }, opened.revision);
    const second = await save({ command: 'bun', timeoutMs: 5000 }, opened.revision);

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'CONFLICT' });
    const list = (await (
      await app.handle(jsonRequest('/mcp/servers', 'GET'))
    ).json()) as McpServerListResponse;
    expect(list.servers[0]).toMatchObject({ command: 'bunx', timeoutMs: null });
    expect(list.servers[0]?.revision).toBe(((await first.json()) as McpServer).revision);
  });

  it('gives a server a new revision when only its secrets change', async () => {
    const app = authedApp();
    const opened = (await (
      await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')))
    ).json()) as McpServer;

    const saved = (await (
      await app.handle(
        jsonRequest(`/mcp/servers/${opened.id}`, 'PUT', { secretEnv: { TOKEN: 'one' } })
      )
    ).json()) as McpServer;

    expect(saved.revision).not.toBe(opened.revision);
  });

  it('binds a server to an owned environment and refuses one that is not', async () => {
    const app = authedApp();
    const stamp = Date.now();
    const environmentId = `mcp-env-${userSeq}-${stamp}`;
    await getDb()
      .insertInto('environments')
      .values({
        id: environmentId,
        userId: testUser.id,
        name: 'WSL for MCP',
        transportKind: 'wsl',
        // Its own distro: the row stays, and tests that remove a runtime ask who else uses one.
        configJson: '{"distro":"mcp-servers-test"}',
        enabled: 1,
        allowInstalls: 0,
        createdAt: stamp,
        updatedAt: stamp,
      })
      .execute();

    const created = await app.handle(
      jsonRequest('/mcp/servers', 'POST', stdioBody('scoped', { environmentId }))
    );
    const payload = (await created.json()) as McpServer;
    expect(created.status).toBe(201);
    expect(payload.environmentId).toBe(environmentId);

    // Moving the server is an ordinary field update — no restart, no re-add.
    const moved = await app.handle(
      jsonRequest(`/mcp/servers/${payload.id}`, 'PUT', { environmentId: 'local' })
    );
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as McpServer).environmentId).toBe('local');

    // Someone else's environment is not addressable, even by exact id.
    const foreign = await app.handle(
      jsonRequest('/mcp/servers', 'POST', stdioBody('foreign', { environmentId: 'not-mine' }))
    );
    expect(foreign.status).toBe(404);
  });

  it('defaults a server with no environment to Local', async () => {
    const app = authedApp();

    const created = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('defaulted')));

    expect(((await created.json()) as McpServer).environmentId).toBe('local');
  });

  it('rejects malformed slugs and invalid transport configs', async () => {
    const app = authedApp();

    const badSlug = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('Bad Slug!')));
    expect(badSlug.status).toBe(422);

    const badUrl = await app.handle(
      jsonRequest('/mcp/servers', 'POST', {
        name: 'Bad URL',
        slug: 'bad-url',
        transport: 'http',
        url: 'ftp://example.com',
      })
    );
    expect(badUrl.status).toBe(422);
    expect(await badUrl.json()).toMatchObject({ code: 'VALIDATION' });
  });

  it('returns 409 for a duplicate slug, scoped per user', async () => {
    const app = authedApp();
    await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));

    const duplicate = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: 'CONFLICT' });

    const otherApp = authedApp(otherUser);
    const sameSlugOtherUser = await otherApp.handle(
      jsonRequest('/mcp/servers', 'POST', stdioBody('github'))
    );
    expect(sameSlugOtherUser.status).toBe(201);
  });

  it('stores http auth headers write-only: names come back, values never do', async () => {
    const app = authedApp();

    const created = await app.handle(
      jsonRequest('/mcp/servers', 'POST', {
        name: 'Remote',
        slug: 'remote',
        transport: 'http',
        url: 'https://mcp.example.com/',
        headers: { Authorization: 'Bearer super-secret-value', 'X-Api-Key': 'also-secret' },
      })
    );
    const payload = (await created.json()) as McpServer;

    expect(created.status).toBe(201);
    expect(payload.headerNames).toEqual(['Authorization', 'X-Api-Key']);
    expect(JSON.stringify(payload)).not.toContain('super-secret-value');
    expect(JSON.stringify(payload)).not.toContain('also-secret');

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    expect(JSON.stringify(await list.json())).not.toContain('super-secret-value');

    const cleared = await app.handle(
      jsonRequest(`/mcp/servers/${payload.id}`, 'PUT', { headers: {} })
    );
    expect(((await cleared.json()) as McpServer).headerNames).toEqual([]);
  });

  it('stores stdio secret env write-only and removes it with the server', async () => {
    const app = authedApp();
    const created = await app.handle(
      jsonRequest('/mcp/servers', 'POST', {
        ...stdioBody('secret-env'),
        secretEnv: { GITHUB_TOKEN: 'stdio-sentinel-secret' },
      })
    );
    const payload = (await created.json()) as McpServer;

    expect(created.status).toBe(201);
    expect(payload.secretEnvNames).toEqual(['GITHUB_TOKEN']);
    expect(JSON.stringify(payload)).not.toContain('stdio-sentinel-secret');

    const removed = await app.handle(jsonRequest(`/mcp/servers/${payload.id}`, 'DELETE'));
    expect(removed.status).toBe(200);
  });

  it('updates a server and enforces merged transport invariants', async () => {
    const app = authedApp();
    const created = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));
    const { id } = (await created.json()) as McpServer;

    const renamed = await app.handle(
      jsonRequest(`/mcp/servers/${id}`, 'PUT', { name: 'Renamed', enabled: false, args: [] })
    );
    const renamedPayload = (await renamed.json()) as McpServer;
    expect(renamed.status).toBe(200);
    expect(renamedPayload).toMatchObject({ name: 'Renamed', enabled: false, args: [] });

    const badSwitch = await app.handle(
      jsonRequest(`/mcp/servers/${id}`, 'PUT', { transport: 'http' })
    );
    expect(badSwitch.status).toBe(422);
    expect(await badSwitch.json()).toMatchObject({ code: 'VALIDATION' });

    await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('other')));
    const slugConflict = await app.handle(
      jsonRequest(`/mcp/servers/${id}`, 'PUT', { slug: 'other' })
    );
    expect(slugConflict.status).toBe(409);
  });

  it('hides other users servers from read, update, and delete', async () => {
    const app = authedApp();
    const created = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));
    const { id } = (await created.json()) as McpServer;

    const otherApp = authedApp(otherUser);
    const update = await otherApp.handle(
      jsonRequest(`/mcp/servers/${id}`, 'PUT', { name: 'Hijacked' })
    );
    const remove = await otherApp.handle(jsonRequest(`/mcp/servers/${id}`, 'DELETE'));
    const probe = await otherApp.handle(jsonRequest(`/mcp/servers/${id}/test`, 'POST'));
    const tools = await otherApp.handle(jsonRequest(`/mcp/servers/${id}/tools`, 'GET'));
    const otherList = await otherApp.handle(jsonRequest('/mcp/servers', 'GET'));

    expect(update.status).toBe(404);
    expect(remove.status).toBe(404);
    expect(probe.status).toBe(404);
    expect(tools.status).toBe(404);
    expect(((await otherList.json()) as McpServerListResponse).servers).toHaveLength(0);
  });

  it('deletes a server', async () => {
    const app = authedApp();
    const created = await app.handle(jsonRequest('/mcp/servers', 'POST', stdioBody('github')));
    const { id } = (await created.json()) as McpServer;

    const removed = await app.handle(jsonRequest(`/mcp/servers/${id}`, 'DELETE'));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    expect(((await list.json()) as McpServerListResponse).servers).toHaveLength(0);

    const missing = await app.handle(jsonRequest(`/mcp/servers/${id}`, 'DELETE'));
    expect(missing.status).toBe(404);
  });

  it('probes a reachable stdio server: connect, tools, connected status', async () => {
    const app = authedApp();
    const created = await app.handle(
      jsonRequest(
        '/mcp/servers',
        'POST',
        stdioBody('echo-fixture', { command: process.execPath, args: [FIXTURE_PATH], env: {} })
      )
    );
    const { id } = (await created.json()) as McpServer;

    const probe = await app.handle(jsonRequest(`/mcp/servers/${id}/test`, 'POST'));
    const probePayload = (await probe.json()) as TestMcpServerResponse;

    expect(probe.status).toBe(200);
    expect(Value.Check(TestMcpServerResponseSchema, probePayload)).toBe(true);
    expect(probePayload.ok).toBe(true);
    expect(probePayload.status).toBe('connected');
    expect(probePayload.tools?.map((tool) => tool.name)).toEqual(['echo', 'env-keys', 'crash']);

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    expect(((await list.json()) as McpServerListResponse).servers[0]?.status).toBe('connected');

    const tools = await app.handle(jsonRequest(`/mcp/servers/${id}/tools`, 'GET'));
    expect(tools.status).toBe(200);
    expect(await tools.json()).toMatchObject({
      tools: [{ name: 'echo' }, { name: 'env-keys' }, { name: 'crash' }],
    });
  });

  // The tool settings list holds no tool of a disabled server, so this read is
  // the only place the page can learn a saved switch from.
  it('lists each tool of a disabled server with its saved switch', async () => {
    const app = authedApp();
    const created = await app.handle(
      jsonRequest(
        '/mcp/servers',
        'POST',
        stdioBody('echo-switches', {
          command: process.execPath,
          args: [FIXTURE_PATH],
          env: {},
          enabled: false,
        })
      )
    );
    const { id } = (await created.json()) as McpServer;
    await upsertToolSettings(getDb(), testUser.id, 'mcp__echo-switches__env-keys', {
      enabled: false,
      parameters: {},
    });

    const response = await app.handle(jsonRequest(`/mcp/servers/${id}/tools`, 'GET'));
    const payload = (await response.json()) as McpServerToolsResponse;

    expect(response.status).toBe(200);
    expect(Value.Check(McpServerToolsResponseSchema, payload)).toBe(true);
    expect(payload.tools.map((tool) => [tool.name, tool.enabled])).toEqual([
      ['echo', true],
      ['env-keys', false],
      ['crash', true],
    ]);
  });

  it('ends the session of a disabled server once its test is done', async () => {
    const app = authedApp();
    const created = await app.handle(
      jsonRequest(
        '/mcp/servers',
        'POST',
        stdioBody('echo-disabled', {
          command: process.execPath,
          args: [FIXTURE_PATH],
          env: {},
          enabled: false,
        })
      )
    );
    const { id } = (await created.json()) as McpServer;
    const statusInList = async () => {
      const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
      return ((await list.json()) as McpServerListResponse).servers[0]?.status;
    };

    const probe = await app.handle(jsonRequest(`/mcp/servers/${id}/test`, 'POST'));
    expect((await probe.json()) as TestMcpServerResponse).toMatchObject({ ok: true });
    expect(await statusInList()).toBe('disconnected');

    // Two reads share the session, so the first one to end may not close it on the other.
    const row = await requireMcpServerRow(getDb(), testUser.id, id);
    const opened = Promise.withResolvers<void>();
    const otherEnded = Promise.withResolvers<void>();
    const statusDuringSlowRead = readFromServerRow(getDb(), row, async () => {
      opened.resolve();
      await otherEnded.promise;
      return await statusInList();
    });
    await opened.promise;
    const other = await app.handle(jsonRequest(`/mcp/servers/${id}/tools`, 'GET'));
    otherEnded.resolve();

    expect(other.status).toBe(200);
    expect(await statusDuringSlowRead).toBe('connected');
    expect(await statusInList()).toBe('disconnected');
  });

  it('reports unresponsive servers through the probe body and 502 on tools', async () => {
    const endpoint = await startSilentMcpHttpEndpoint();
    try {
      const app = authedApp();
      const created = await app.handle(
        jsonRequest('/mcp/servers', 'POST', {
          name: 'Unreachable',
          slug: 'unreachable',
          transport: 'http',
          url: endpoint.url,
          timeoutMs: 250,
        })
      );
      const { id } = (await created.json()) as McpServer;

      const probe = await app.handle(jsonRequest(`/mcp/servers/${id}/test`, 'POST'));
      const probePayload = (await probe.json()) as TestMcpServerResponse;

      expect(endpoint.requests).toEqual(['POST /']);
      expect(probe.status).toBe(200);
      expect(Value.Check(TestMcpServerResponseSchema, probePayload)).toBe(true);
      expect(probePayload.ok).toBe(false);
      expect(probePayload.status).toBe('error');
      expect(probePayload.error).toBeString();
      // The page reads the list again after a test, and has to find the same answer there.
      const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
      expect(((await list.json()) as McpServerListResponse).servers[0]).toMatchObject({
        status: 'error',
        statusError: probePayload.error,
      });

      const tools = await app.handle(jsonRequest(`/mcp/servers/${id}/tools`, 'GET'));
      expect(endpoint.requests).toEqual(['POST /', 'POST /']);
      expect(tools.status).toBe(502);
      expect(await tools.json()).toMatchObject({ code: 'PROVIDER_ERROR' });
    } finally {
      await endpoint.stop();
    }
  });
});

it('leaves the session of an edited server alone when a test of the old one fails', async () => {
  const endpoint = await startSilentMcpHttpEndpoint();
  try {
    const app = authedApp();
    const created = await app.handle(
      jsonRequest('/mcp/servers', 'POST', {
        name: 'Edited',
        slug: 'edited',
        transport: 'http',
        url: endpoint.url,
        timeoutMs: 1_500,
      })
    );
    const { id } = (await created.json()) as McpServer;
    const oldTest = app.handle(jsonRequest(`/mcp/servers/${id}/test`, 'POST'));
    while (endpoint.requests.length === 0) await Bun.sleep(10);

    await app.handle(
      jsonRequest(`/mcp/servers/${id}`, 'PUT', {
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_PATH],
        timeoutMs: null,
      })
    );
    const tools = await app.handle(jsonRequest(`/mcp/servers/${id}/tools`, 'GET'));
    expect(tools.status).toBe(200);
    expect(await (await oldTest).json()).toMatchObject({ ok: false });

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    expect(((await list.json()) as McpServerListResponse).servers[0]?.status).toBe('connected');
  } finally {
    await endpoint.stop();
  }
});

describe('credentials outside the write-only fields', () => {
  const ARGS = ['serve', '--api-key', 'PRIVATE', '--token=PRIVATE', '--port', '80'];
  const ENV = { SLACK: 'PRIVATE' };
  // Nothing listens on port 1.
  const URL_WITH_KEY = 'http://ada:PRIVATE@127.0.0.1:1/mcp?api_key=PRIVATE&page=2';

  async function createServers() {
    const user = await insertTestUser();
    const app = authedApp(user);
    const stdio = stdioBody('local', { args: ARGS, env: ENV });
    const http = { name: 'Web', slug: 'web', transport: 'http', url: URL_WITH_KEY };
    const ids: string[] = [];
    for (const body of [stdio, http]) {
      const created = await app.handle(jsonRequest('/mcp/servers', 'POST', body));
      expect(created.status, `(POST ${body.slug}): expected status 201`).toBe(201);
      ids.push(((await created.json()) as McpServer).id);
    }
    return { app, user, httpId: ids[1] };
  }

  async function readWithKey(userId: string, scope: 'read-only' | 'full', path: string) {
    const { key } = await createUsableApiKey(userId, scope);
    const app = createApiTestApp(apiKeyGuard, mcpServerRoutes);
    return app.handle(
      new Request(`http://localhost${path}`, { headers: { [API_KEY_HEADER]: key } })
    );
  }

  it('hides them from a read-only key and keeps the rest', async () => {
    const { user } = await createServers();

    const response = await readWithKey(user.id, 'read-only', '/mcp/servers');
    const { servers } = (await response.json()) as McpServerListResponse;

    expect(JSON.stringify(servers)).not.toContain('PRIVATE');
    expect(servers.every((server) => Value.Check(McpServerSchema, server))).toBe(true);
    expect(servers).toMatchObject([
      {
        command: 'bun',
        args: ['serve', '--api-key', '[hidden]', '[hidden]', '--port', '80'],
        env: { SLACK: '[hidden]' },
      },
      { url: 'http://127.0.0.1:1/mcp?api_key=&page=2' },
    ]);
  });

  it('hides from a read-only key a command line that holds one', async () => {
    const user = await insertTestUser();
    const script = `curl -H 'X-Api-Key: PRIVATE' https://x.test`;
    const body = {
      ...stdioBody('script', { args: ['-c', script, '--key', 'PRIVATE', '--key', 'server.pem'] }),
      command: 'npx server --token PRIVATE',
    };
    const created = await authedApp(user).handle(jsonRequest('/mcp/servers', 'POST', body));
    expect(created.status, '(POST script): expected status 201').toBe(201);

    const response = await readWithKey(user.id, 'read-only', '/mcp/servers');

    expect(((await response.json()) as McpServerListResponse).servers).toMatchObject([
      {
        command: '[hidden]',
        args: ['-c', '[hidden]', '--key', '[hidden]', '--key', 'server.pem'],
      },
    ]);
  });

  it('shows them to a session and a full key, which would save a mask back', async () => {
    const { app, user } = await createServers();
    const stored = [{ args: ARGS, env: ENV }, { url: URL_WITH_KEY }];

    const session = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    expect(((await session.json()) as McpServerListResponse).servers).toMatchObject(stored);

    const key = await readWithKey(user.id, 'full', '/mcp/servers');
    expect(((await key.json()) as McpServerListResponse).servers).toMatchObject(stored);
  });

  it('names the server it could not reach without the credentials in its URL', async () => {
    const { app, httpId } = await createServers();

    const tools = await app.handle(jsonRequest(`/mcp/servers/${httpId}/tools`, 'GET'));
    const failure = await tools.text();
    expect(tools.status).toBe(502);
    expect(failure).toContain('127.0.0.1:1/mcp');
    expect(failure).not.toContain('PRIVATE');

    const list = await app.handle(jsonRequest('/mcp/servers', 'GET'));
    const { servers } = (await list.json()) as McpServerListResponse;
    const statusError = servers.find((server) => server.id === httpId)?.statusError;
    expect(statusError).toContain('127.0.0.1:1/mcp');
    expect(statusError).not.toContain('PRIVATE');
  });
});

describe('POST /mcp/elicitations/:id/respond', () => {
  it('resolves a pending elicitation for the owner and 404s otherwise', async () => {
    const { bindElicitationSink, createPendingElicitation, resetElicitationRegistryForTest } =
      await import('../../../src/services/mcp/elicitation-registry');
    resetElicitationRegistryForTest();

    const app = authedApp();
    const missing = await app.handle(
      jsonRequest('/mcp/elicitations/missing/respond', 'POST', { action: 'cancel' })
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 'NOT_FOUND' });

    let elicitationId = '';
    bindElicitationSink(testUser.id, 'server-1', 'call-1', (part) => {
      elicitationId = part.elicitationId;
    });
    const wait = createPendingElicitation({
      userId: testUser.id,
      serverId: 'server-1',
      serverSlug: 'demo',
      toolCallId: 'call-1',
      message: 'Need a name',
      fields: [{ name: 'name', required: true, kind: 'string' }],
    });

    const accepted = await app.handle(
      jsonRequest(`/mcp/elicitations/${elicitationId}/respond`, 'POST', {
        action: 'accept',
        content: { name: 'Ada' },
      })
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, status: 'accepted' });
    await expect(wait).resolves.toEqual({ action: 'accept', content: { name: 'Ada' } });

    const again = await app.handle(
      jsonRequest(`/mcp/elicitations/${elicitationId}/respond`, 'POST', { action: 'cancel' })
    );
    expect(again.status).toBe(404);
  });
});
