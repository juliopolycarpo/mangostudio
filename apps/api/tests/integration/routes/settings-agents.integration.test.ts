import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentMarkdownPreviewResponseSchema,
  type AgentProfile,
  type AgentProfileListResponse,
  AgentProfileListResponseSchema,
  AgentProfileSchema,
  type AgentProfileUpsertBody,
  type StoredAgentProfile,
} from '@mangostudio/shared/agents';
import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { sql } from 'kysely';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { loadConfigForTest } from '../../../src/lib/config';
import {
  createAgentProfile,
  getAgentProfile,
} from '../../../src/modules/agents/application/agent-settings-service';
import { updateAppSettings } from '../../../src/modules/app-settings/application/app-settings-service';
import { errorHandler } from '../../../src/plugins/error-handler';
import { settingsRoutes } from '../../../src/routes/settings';
import { makeTestIdentity, type UserFixture } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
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
 * "synthesizes default from enabled tools, …" then reads,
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
  describe('two tabs editing the same agent', () => {
    const body: AgentProfileUpsertBody = {
      name: 'Researcher',
      description: '',
      role: 'subagent',
      systemPrompt: 'Research first.',
      toolNames: [],
      toolsEnabled: true,
      subagentIds: [],
      metadata: {},
    };

    function openAgent(agentId: string) {
      const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
      restoreAuth = restore;
      const url = `/settings/agents/${agentId}`;
      const read = async () =>
        (await (await app.handle(jsonRequest(url, 'GET'))).json()) as StoredAgentProfile;
      const save = (edit: Partial<AgentProfileUpsertBody>, revision?: string) =>
        app.handle(
          jsonRequest(url, 'PUT', { ...body, ...edit }, revision ? { 'if-match': revision } : {})
        );
      return { read, save };
    }

    for (const agentId of ['default', 'user:researcher']) {
      it(`refuses the older edit of ${agentId} and keeps what the other tab saved`, async () => {
        if (agentId !== 'default') createAgentProfile(testUser.id, { ...body, slug: 'researcher' });
        const { read, save } = openAgent(agentId);
        const opened = await read();

        const first = await save({ systemPrompt: 'Tab one.' }, opened.revision);
        const second = await save({ description: 'Tab two.' }, opened.revision);

        expect(first.status).toBe(200);
        expect(second.status).toBe(409);
        expect(await second.json()).toMatchObject({ code: 'CONFLICT' });
        const stored = await read();
        expect(stored).toMatchObject({ systemPrompt: 'Tab one.', description: '' });
        expect(stored.revision).toBe(((await first.json()) as StoredAgentProfile).revision);
        expect((await save({ description: 'Tab two.' }, stored.revision)).status).toBe(200);
      });
    }

    it('refuses an edit when a program changed the agent file since it was read', async () => {
      createAgentProfile(testUser.id, { ...body, slug: 'researcher' });
      const { read, save } = openAgent('user:researcher');
      const opened = await read();
      const path = join(agentsDir, 'researcher.md');
      writeFileSync(path, `${readFileSync(path, 'utf8')}\nAdded in an editor.\n`);

      expect((await save({}, opened.revision)).status).toBe(409);
      expect(readFileSync(path, 'utf8')).toContain('Added in an editor.');
    });

    it('keeps the frontmatter that another program wrote, and refuses one it cannot save', async () => {
      const { read, save } = openAgent('user:researcher');
      const path = join(agentsDir, 'researcher.md');
      const file =
        '---\nname: researcher\nhooks: # nested\n  Stop:\n    - command: echo hi\n---\n\nResearch.\n';
      writeFileSync(path, file);
      const { revision, ...opened } = await read();

      const saved = await save({ ...opened, description: 'Finds things.' }, revision);

      expect(saved.status).toBe(200);
      const expected = file.replace('echo hi\n', 'echo hi\ndescription: "Finds things."\n');
      expect(readFileSync(path, 'utf8')).toBe(expected);

      const refused = await save({ ...opened, frontmatter: 'role: nobody' });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ code: 'VALIDATION' });
      expect(readFileSync(path, 'utf8')).toBe(expected);
    });

    it('still saves for a client that sends no revision', async () => {
      const { read, save } = openAgent('default');

      expect((await save({ systemPrompt: 'One.' })).status).toBe(200);
      expect((await save({ systemPrompt: 'Two.' })).status).toBe(200);
      expect((await read()).systemPrompt).toBe('Two.');
    });
  });

  it('logs an unexpected failure behind the generic 500', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, errorHandler, settingsRoutes);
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
        error: 'An internal error occurred',
        code: 'INTERNAL',
      });
      expect(errorLog.mock.calls.map((call) => call.map(String).join(' '))).toEqual([
        expect.stringContaining('[error-handler][SQLiteError] SQLiteError: agent settings refused'),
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

  it('gives an unsaved default every tool, without copies of app-level turn settings', async () => {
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
      // The settings page shows only the agent's own prompt; turns get the setting.
      systemPrompt: '',
    });
    expect(payload).not.toHaveProperty('thinkingEnabled');
    expect(payload).not.toHaveProperty('reasoningEffort');
    expect(payload).not.toHaveProperty('maxToolIterations');
    expect((await getAgentProfile(getDb(), testUser.id, 'default')).systemPrompt).toBe(
      'Legacy chat prompt'
    );
    // Disabled tools are withheld when a turn resolves, not by naming the rest.
    expect(payload.toolNames).toEqual(['*']);
  });

  // The editor sends back what it was shown, so a shown list would be stored.
  it('keeps allowing every tool after another field of a built-in agent is saved', async () => {
    const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
    restoreAuth = restore;
    for (const agentId of ['default', 'explore']) {
      const url = `/settings/agents/${agentId}`;
      const opened = (await (await app.handle(jsonRequest(url, 'GET'))).json()) as AgentProfile;
      const { id: _id, kind: _kind, source: _source, ...fields } = opened;

      const saved = await app.handle(
        jsonRequest(url, 'PUT', { ...fields, description: 'Edited.' })
      );

      expect(saved.status).toBe(200);
      expect((await getAgentProfile(getDb(), testUser.id, agentId)).toolNames).toEqual(['*']);
    }
  });

  describe('Default agent system prompt', () => {
    async function setTextSystemPrompt(textSystemPrompt: string): Promise<void> {
      await updateAppSettings(getDb(), testUser.id, {
        promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt },
      });
    }

    /** Opens the Default agent, applies the edit and saves, as the agents page does. */
    async function editDefaultAgent(edit: Partial<AgentProfileUpsertBody>): Promise<AgentProfile> {
      restoreAuth?.();
      const { app, restore } = createAuthenticatedApiTestApp(testUser, settingsRoutes);
      restoreAuth = restore;
      const opened = (await (
        await app.handle(new Request('http://localhost/settings/agents/default'))
      ).json()) as AgentProfile;
      const { id: _id, kind: _kind, source: _source, ...fields } = opened;
      const saved = await app.handle(
        new Request('http://localhost/settings/agents/default', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...fields, ...edit }),
        })
      );
      expect(saved.status).toBe(200);
      return (await saved.json()) as AgentProfile;
    }

    async function promptOfTurns(): Promise<string> {
      return (await getAgentProfile(getDb(), testUser.id, 'default')).systemPrompt;
    }

    it('keeps following the text system prompt setting after another field is saved', async () => {
      await setTextSystemPrompt('First prompt');
      await editDefaultAgent({ toolNames: ['read_file'] });
      expect(await promptOfTurns()).toBe('First prompt');

      await setTextSystemPrompt('Second prompt');

      expect(await promptOfTurns()).toBe('Second prompt');
      expect((await getAgentProfile(getDb(), testUser.id, 'default')).toolNames).toEqual([
        'read_file',
      ]);
    });

    it('uses its own prompt instead of the setting until that prompt is cleared', async () => {
      await setTextSystemPrompt('Setting prompt');
      const saved = await editDefaultAgent({ systemPrompt: 'Own prompt' });
      expect(saved.systemPrompt).toBe('Own prompt');
      expect(await promptOfTurns()).toBe('Own prompt');

      const cleared = await editDefaultAgent({ systemPrompt: '  ' });

      expect(cleared.systemPrompt.trim()).toBe('');
      expect(await promptOfTurns()).toBe('Setting prompt');
    });

    it('does not lend the setting to another agent with an empty prompt', async () => {
      await setTextSystemPrompt('Setting prompt');
      createAgentProfile(testUser.id, {
        name: 'Blank',
        description: '',
        role: 'primary',
        systemPrompt: '',
        toolNames: [],
        toolsEnabled: false,
        subagentIds: [],
        metadata: {},
      });

      expect((await getAgentProfile(getDb(), testUser.id, 'user:blank')).systemPrompt).toBe('');
    });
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
