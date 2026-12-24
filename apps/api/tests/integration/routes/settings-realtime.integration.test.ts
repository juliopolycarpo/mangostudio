import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import type { McpServer } from '@mangostudio/shared/mcp';
import {
  REALTIME_WRITER_ID_HEADER,
  type RealtimeInvalidateEvent,
  RealtimeInvalidateMessageSchema,
  SETTINGS_TOPIC,
  type SettingsScope,
} from '@mangostudio/shared/realtime';
import Value from 'typebox/value';

import { loadConfigForTest } from '../../../src/lib/config';
import { mcpServerRoutes } from '../../../src/modules/mcp-servers/http/mcp-server-routes';
import { settingsRoutes } from '../../../src/routes/settings';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../src/services/realtime/realtime-bus';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const TEST_USER = {
  id: 'settings-realtime-user',
  name: 'Settings Realtime User',
  email: 'settings-realtime@mangostudio.test',
};

const OTHER_USER = {
  id: 'settings-realtime-other-user',
  name: 'Other Settings Realtime User',
  email: 'other-settings-realtime@mangostudio.test',
};

let restoreAuth: (() => void) | null = null;
let unsubscribe: (() => void) | null = null;
let events: RealtimeInvalidateEvent[] = [];
type SettingsInvalidateEvent = Extract<RealtimeInvalidateEvent, { topic: typeof SETTINGS_TOPIC }>;

function collectEventsFor(userId: string): void {
  const bus = createRealtimeBus();
  setRealtimeBusForTests(bus);
  events = [];
  unsubscribe = bus.subscribe(userId, (event) => {
    events.push(event);
  });
}

function settingsScopes(): (readonly SettingsScope[] | undefined)[] {
  return events
    .filter((event): event is SettingsInvalidateEvent => event.topic === SETTINGS_TOPIC)
    .map((event) => event.scopes);
}

/** The writer id each published settings event carries, `undefined` when it has none. */
function settingsWriterIds(): (string | undefined)[] {
  return events
    .filter((event): event is SettingsInvalidateEvent => event.topic === SETTINGS_TOPIC)
    .map((event) => event.writerId);
}

beforeEach(() => {
  collectEventsFor(TEST_USER.id);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
  setRealtimeBusForTests(undefined);
  restoreAuth?.();
  restoreAuth = null;
});

describe('settings realtime invalidation', () => {
  it('publishes the app section after an app settings write', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest('/settings/app', 'PUT', {
        ...DEFAULT_APP_SETTINGS,
        externalApiSettings: { enabled: true },
      })
    );

    expect(response.status).toBe(200);
    expect(settingsScopes()).toEqual([['app']]);
  });

  it('names the writing tab on the app event when the write sends its writer id', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest(
        '/settings/app',
        'PUT',
        { externalApiSettings: { enabled: true } },
        { [REALTIME_WRITER_ID_HEADER]: 'tab-writer-1' }
      )
    );

    expect(response.status).toBe(200);
    expect(settingsWriterIds()).toEqual(['tab-writer-1']);
    expect(events.every((event) => Value.Check(RealtimeInvalidateMessageSchema, event))).toBe(true);
  });

  it('publishes no writer id for a write that sent none', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest('/settings/app', 'PUT', { externalApiSettings: { enabled: true } })
    );

    expect(response.status).toBe(200);
    expect(settingsWriterIds()).toEqual([undefined]);
    // The key is absent, not `writerId: undefined`: the frame must match what an
    // older hub would have sent.
    expect(events.every((event) => !('writerId' in event))).toBe(true);
  });

  it('saves normally and drops a malformed writer id instead of publishing it', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest(
        '/settings/app',
        'PUT',
        { externalApiSettings: { enabled: true } },
        { [REALTIME_WRITER_ID_HEADER]: 'w'.repeat(65) }
      )
    );

    // A correlation token must never turn into a rejected save: the writing tab
    // just reads the unnamed event as someone else's and refetches once.
    expect(response.status).toBe(200);
    expect(settingsWriterIds()).toEqual([undefined]);
  });

  it('keeps each writer id attached to its own write when two tabs save in a row', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    await app.handle(
      jsonRequest(
        '/settings/app',
        'PUT',
        { externalApiSettings: { enabled: true } },
        { [REALTIME_WRITER_ID_HEADER]: 'tab-a' }
      )
    );
    await app.handle(
      jsonRequest(
        '/settings/app',
        'PUT',
        { externalApiSettings: { enabled: false } },
        { [REALTIME_WRITER_ID_HEADER]: 'tab-b' }
      )
    );

    expect(settingsWriterIds()).toEqual(['tab-a', 'tab-b']);
  });

  it('publishes the provider section after a provider settings write', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest('/settings/providers/openai', 'PUT', { thinkingEnabled: true })
    );

    expect(response.status).toBe(200);
    expect(settingsScopes()).toEqual([['provider']]);
  });

  it('publishes the tool section after a tool settings write', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest('/settings/tools/get_current_datetime', 'PUT', { enabled: false })
    );

    expect(response.status).toBe(200);
    expect(settingsScopes()).toEqual([['tool']]);
  });

  it('publishes the agent section, naming the tab, for every write to an agent', async () => {
    const agentsDir = mkdtempSync(join(tmpdir(), 'mango-agent-realtime-'));
    loadConfigForTest({
      agents: { dir: agentsDir },
      auth: { secret: 'test-secret-at-least-32-characters-long', url: '' },
    });
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;
    const agent = {
      name: 'Realtime agent',
      description: '',
      role: 'primary',
      systemPrompt: '',
      toolNames: [],
      toolsEnabled: true,
      subagentIds: [],
      metadata: {},
    };
    const headers = { [REALTIME_WRITER_ID_HEADER]: 'tab-writer-1' };
    const url = '/settings/agents/user:realtime-agent';

    try {
      const statuses = [
        await app.handle(jsonRequest('/settings/agents', 'POST', agent, headers)),
        await app.handle(jsonRequest(url, 'PUT', agent, headers)),
        await app.handle(jsonRequest(url, 'PUT', agent, { ...headers, 'if-match': '"old"' })),
        await app.handle(jsonRequest(url, 'DELETE', undefined, headers)),
      ].map((response) => response.status);

      // The refused write in the middle changed nothing, so it announces nothing.
      expect(statuses).toEqual([200, 200, 409, 200]);
      expect(settingsScopes()).toEqual([['agent'], ['agent'], ['agent']]);
      expect(settingsWriterIds()).toEqual(['tab-writer-1', 'tab-writer-1', 'tab-writer-1']);
    } finally {
      removeFixtureDirSync({ role: 'settings-realtime-agents', path: agentsDir });
    }
  });

  it('publishes the mcp section, naming the tab, for every write to a server', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, mcpServerRoutes);
    restoreAuth = restore;
    const headers = { [REALTIME_WRITER_ID_HEADER]: 'tab-writer-1' };

    const created = (await (
      await app.handle(
        jsonRequest(
          '/mcp/servers',
          'POST',
          { name: 'Realtime', slug: 'realtime', transport: 'stdio', command: 'bun', args: [] },
          headers
        )
      )
    ).json()) as McpServer;
    const url = `/mcp/servers/${created.id}`;
    await app.handle(jsonRequest(url, 'PUT', { enabled: false }, headers));
    await app.handle(jsonRequest(url, 'DELETE', undefined, headers));

    expect(settingsScopes()).toEqual([['mcp'], ['mcp'], ['mcp']]);
    expect(settingsWriterIds()).toEqual(['tab-writer-1', 'tab-writer-1', 'tab-writer-1']);
  });

  it('does not publish when the write is rejected', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest('/settings/tools/not_a_real_tool', 'PUT', { enabled: false })
    );

    expect(response.status).toBe(404);
    expect(events).toEqual([]);
  });

  it('scopes the event to the writing user', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(OTHER_USER, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      jsonRequest('/settings/app', 'PUT', {
        ...DEFAULT_APP_SETTINGS,
        externalApiSettings: { enabled: true },
      })
    );

    expect(response.status).toBe(200);
    expect(events).toEqual([]);
  });
});
