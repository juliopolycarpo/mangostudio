import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentMarkdownPreviewResponseSchema,
  type AgentProfile,
  type AgentProfileListResponse,
  AgentProfileListResponseSchema,
  AgentProfileSchema,
} from '@mangostudio/shared/agents';
import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { sql } from 'kysely';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { loadConfigForTest } from '../../../src/lib/config';
import { settingsRoutes } from '../../../src/routes/settings';
import { makeTestIdentity, type UserFixture } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const TEST_AUTH_SECRET = 'test-secret-at-least-32-characters-long';

/**
 * Fresh identities per test, because the rows these tests write are keyed by
 * user and nothing truncates them in between.
 *
 * Every settings route here persists per-user state into the shared in-memory
 * database — `user_app_settings`, `user_tool_settings`, and the built-in agent
 * overrides a `PUT` saves — and `setupTestEnvironment()` migrates that database
 * once per process. Isolation does not help: `--isolate` gives each *file* a
 * fresh module graph, not each test. With fixed ids the file was therefore
 * order-dependent, and in one direction it failed: run "updates built-in
 * default settings per user" first and its persisted `default` override is what
 * "synthesizes default from legacy app settings and enabled tools" then reads,
 * so the assertion on `Legacy chat prompt` gets `Persisted chat prompt`.
 * Reproduced with `bun test --randomize --seed=2` (also 4, 5, 6; 1, 3, 7, 8 are
 * clean), and it is what the randomized-order nightly has reported every night
 * since that workflow landed.
 *
 * `makeTestIdentity` (tests/support/factories) mints them, so the namespacing
 * rule is one helper rather than a per-file counter.
 */
let testUser: UserFixture;
let otherUser: UserFixture;

let restoreAuth: (() => void) | null = null;
let agentsDir: string;

beforeEach(() => {
  testUser = makeTestIdentity('agent-settings-user', 'Agent Settings User');
  otherUser = makeTestIdentity('agent-settings-other-user', 'Other Agent Settings User');
  agentsDir = mkdtempSync(join(tmpdir(), 'mango-agent-routes-'));
  loadConfigForTest({
    agents: { dir: agentsDir },
    auth: { secret: TEST_AUTH_SECRET, url: '' },
  });
});

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  removeFixtureDirSync({ role: 'settings-agents', path: agentsDir });
});

describe('settings agents routes', () => {
  it('logs an unexpected failure behind the generic 500', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;
    const db = getDb();
    const errorLog = spyOn(console, 'error').mockImplementation(() => undefined);
    await sql`CREATE TRIGGER refuse_agent_settings BEFORE INSERT ON user_agent_settings BEGIN SELECT RAISE(ABORT, 'agent settings refused'); END`.execute(
      db
    );
    try {
      const response = await app.handle(
        new Request('http://localhost/settings/agents/default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Default',
            description: 'Custom default profile.',
            role: 'primary',
            systemPrompt: 'Refused prompt',
            thinkingEnabled: true,
            reasoningEffort: 'high',
            maxToolIterations: 3,
            toolNames: [],
            toolsEnabled: false,
            subagentIds: [],
            metadata: {},
          }),
        })
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: 'Unexpected agent settings error.',
        code: 'INTERNAL',
      });
      expect(errorLog.mock.calls.map((call) => call.map(String).join(' '))).toEqual([
        expect.stringContaining('[agents] Unexpected error: SQLiteError: agent settings refused'),
      ]);
    } finally {
      await sql`DROP TRIGGER IF EXISTS refuse_agent_settings`.execute(db);
      errorLog.mockRestore();
    }
  });

  it('lists built-in default and explore agents for authenticated users', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/agents'));
    const payload = (await response.json()) as AgentProfileListResponse;

    expect(response.status).toBe(200);
    expect(Value.Check(AgentProfileListResponseSchema, payload)).toBe(true);
    expect(payload.agents.map((agent) => agent.id)).toEqual(['default', 'explore']);
    expect(payload.agents.find((agent) => agent.id === 'default')?.source).toEqual({
      type: 'builtin',
    });
    expect(payload.agents.find((agent) => agent.id === 'explore')).toMatchObject({
      role: 'subagent',
      kind: 'builtin',
    });
  });

  it('synthesizes default from legacy app settings and enabled tools', async () => {
    await getDb()
      .insertInto('user_app_settings')
      .values({
        id: `agent-legacy-app-settings-${testUser.id}`,
        userId: testUser.id,
        settingsJson: JSON.stringify({
          ...DEFAULT_APP_SETTINGS,
          promptSettings: {
            ...DEFAULT_APP_SETTINGS.promptSettings,
            textSystemPrompt: 'Legacy chat prompt',
          },
          thinkingEnabled: true,
          reasoningEffort: 'high',
          maxToolIterations: 4,
        }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .execute();
    await getDb()
      .insertInto('user_tool_settings')
      .values({
        id: `agent-disabled-tool-${testUser.id}`,
        userId: testUser.id,
        toolName: 'generate_image',
        enabled: 0,
        parametersJson: '{}',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .execute();
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const response = await app.handle(new Request('http://localhost/settings/agents/default'));
    const payload = (await response.json()) as AgentProfile;

    expect(response.status).toBe(200);
    expect(Value.Check(AgentProfileSchema, payload)).toBe(true);
    expect(payload).toMatchObject({
      id: 'default',
      systemPrompt: 'Legacy chat prompt',
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxToolIterations: 4,
    });
    expect(payload.toolNames).not.toContain('generate_image');
    expect(payload.toolNames.length).toBeGreaterThan(0);
  });

  it('updates built-in default settings per user', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const update = await app.handle(
      new Request('http://localhost/settings/agents/default', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Default',
          description: 'Custom default profile.',
          role: 'primary',
          systemPrompt: 'Persisted chat prompt',
          thinkingEnabled: true,
          reasoningEffort: 'xhigh',
          maxToolIterations: 1_000,
          toolNames: ['read_file'],
          toolsEnabled: true,
          subagentIds: [],
          metadata: {},
        }),
      })
    );
    const payload = (await update.json()) as AgentProfile;

    expect(update.status).toBe(200);
    expect(payload).toMatchObject({
      id: 'default',
      systemPrompt: 'Persisted chat prompt',
      maxToolIterations: 1_000,
    });

    restoreAuth?.();
    const other = createAuthenticatedApiTestApp(otherUser, settingsRoutes);
    restoreAuth = other.restore;

    const otherResponse = await other.app.handle(
      new Request('http://localhost/settings/agents/default')
    );
    const otherPayload = (await otherResponse.json()) as AgentProfile;

    expect(otherResponse.status).toBe(200);
    expect(otherPayload.systemPrompt).toBe('');
  });

  it('updates built-in explore settings per user and returns the saved profile in the list endpoint', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const update = await app.handle(
      new Request('http://localhost/settings/agents/explore', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Explore',
          description: 'Custom explore profile.',
          role: 'subagent',
          systemPrompt: 'Explore with persisted prompt.',
          thinkingEnabled: true,
          reasoningEffort: 'high',
          maxToolIterations: 3,
          toolNames: [],
          toolsEnabled: false,
          subagentIds: [],
          metadata: {},
        }),
      })
    );
    const payload = (await update.json()) as AgentProfile;

    expect(update.status).toBe(200);
    expect(payload).toMatchObject({
      id: 'explore',
      systemPrompt: 'Explore with persisted prompt.',
    });

    const listResponse = await app.handle(new Request('http://localhost/settings/agents'));
    const listPayload = (await listResponse.json()) as AgentProfileListResponse;

    expect(listResponse.status).toBe(200);
    expect(listPayload.agents.find((agent) => agent.id === 'explore')?.systemPrompt).toBe(
      'Explore with persisted prompt.'
    );

    restoreAuth?.();
    const other = createAuthenticatedApiTestApp(otherUser, settingsRoutes);
    restoreAuth = other.restore;

    const otherListResponse = await other.app.handle(
      new Request('http://localhost/settings/agents')
    );
    const otherListPayload = (await otherListResponse.json()) as AgentProfileListResponse;

    expect(otherListResponse.status).toBe(200);
    expect(otherListPayload.agents.find((agent) => agent.id === 'explore')?.systemPrompt).toContain(
      'Final Report'
    );
  });

  it('creates, reads, updates, and deletes markdown-backed user agents', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const create = await app.handle(
      new Request('http://localhost/settings/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Researcher',
          description: 'Finds context.',
          role: 'both',
          systemPrompt: 'Research first.',
          toolNames: ['read_file'],
          toolsEnabled: true,
          subagentIds: [],
          metadata: { color: 'mango' },
        }),
      })
    );
    const created = (await create.json()) as AgentProfile;

    expect(create.status).toBe(200);
    expect(created.id).toBe('user:researcher');
    expect(existsSync(join(agentsDir, 'researcher.md'))).toBe(true);

    const read = await app.handle(new Request('http://localhost/settings/agents/user:researcher'));
    const readPayload = (await read.json()) as AgentProfile;
    expect(read.status).toBe(200);
    expect(readPayload.systemPrompt).toBe('Research first.');

    const update = await app.handle(
      new Request('http://localhost/settings/agents/user:researcher', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Researcher',
          description: 'Finds context.',
          role: 'both',
          systemPrompt: 'Research and cite files.',
          thinkingEnabled: true,
          reasoningEffort: 'high',
          maxToolIterations: 25,
          toolNames: ['read_file', 'list_directory'],
          toolsEnabled: true,
          subagentIds: [],
          metadata: {},
        }),
      })
    );
    const updated = (await update.json()) as AgentProfile;
    expect(update.status).toBe(200);
    expect(updated).toMatchObject({
      systemPrompt: 'Research and cite files.',
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxToolIterations: 25,
    });

    // Eden Treaty percent-encodes path params; the route must resolve the decoded id.
    const deleted = await app.handle(
      new Request('http://localhost/settings/agents/user%3Aresearcher', { method: 'DELETE' })
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ success: true });
    expect(existsSync(join(agentsDir, 'researcher.md'))).toBe(false);
  });

  it('previews markdown and returns typed validation errors', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;

    const preview = await app.handle(
      new Request('http://localhost/settings/agents/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'user:preview-agent',
          markdown: '---\nname: Preview Agent\nrole: subagent\n---\nPreview prompt.',
        }),
      })
    );
    const payload = await preview.json();

    expect(preview.status).toBe(200);
    expect(Value.Check(AgentMarkdownPreviewResponseSchema, payload)).toBe(true);
    expect(payload).toMatchObject({ profile: { id: 'user:preview-agent', role: 'subagent' } });

    const invalid = await app.handle(
      new Request('http://localhost/settings/agents/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: '---\nname: Bad\nrole: worker\n---\nPrompt.' }),
      })
    );

    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ code: 'VALIDATION' });
  });
});
