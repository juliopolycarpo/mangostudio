/**
 * resolveTurnContext reading the chat row: the workdir it stores reaches
 * TurnContext as both a policy and a prompt section, so prompts and
 * filesystem tools agree; the runner it stores names the agent that runs the
 * turn when the request does not.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDb } from '../../../../src/db/database';
import { loadConfigForTest } from '../../../../src/lib/config';
import { updateAgentProfile } from '../../../../src/modules/agents/application/agent-settings-service';
import { resolveTurnContext } from '../../../../src/modules/generation/application/resolve-turn-context';
import {
  resetSkillsCache,
  setThirdPartySkillDirsForTest,
} from '../../../../src/modules/skills/application/skill-discovery';
import { WORKDIR_RESTRICTED_PROMPT_LINE } from '../../../../src/modules/workspaces/application/workdir-prompt-section';
import {
  insertTestChat,
  insertTestConnector,
  insertTestUser,
  type UserFixture,
} from '../../../support/factories';
import {
  FakeAgentProvider,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const MODEL_ID = 'workdir-scope-model';

const installProvider = useProviderOverride();

let user: UserFixture;
let chatId: string;
let boundWorkdir: string;
let agentsDir: string;
let skillsDir: string;

async function allowAllToolsForDefaultAgent(): Promise<void> {
  await updateAgentProfile(getDb(), user.id, 'default', {
    name: 'Default',
    description: '',
    role: 'both',
    systemPrompt: '',
    toolNames: ['*'],
    toolsEnabled: true,
    subagentIds: [],
    metadata: {},
  });
}

beforeEach(async () => {
  agentsDir = mkdtempSync(join(tmpdir(), 'mango-workdir-scope-agents-'));
  boundWorkdir = mkdtempSync(join(tmpdir(), 'mango-bound-workdir-'));
  skillsDir = mkdtempSync(join(tmpdir(), 'mango-workdir-scope-skills-'));
  loadConfigForTest({
    auth: { secret: 'test-secret-at-least-32-characters-long', url: 'http://localhost:3001' },
    database: { path: ':memory:' },
    skills: { dir: skillsDir },
  });
  setThirdPartySkillDirsForTest({ agents: agentsDir });
  resetSkillsCache();

  user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir: boundWorkdir, restrictToolsToWorkdir: 1 });
  chatId = chat.id;
  await insertTestConnector(user.id, { enabledModels: [MODEL_ID] });
  await allowAllToolsForDefaultAgent();
  installProvider(new FakeAgentProvider(() => []));
});

afterEach(() => {
  setThirdPartySkillDirsForTest(null);
  resetSkillsCache();
  removeFixtureDirSync({ role: 'resolve-turn-context-workdir', path: agentsDir });
  removeFixtureDirSync({ role: 'resolve-turn-context-workdir', path: boundWorkdir });
  removeFixtureDirSync({ role: 'resolve-turn-context-workdir', path: skillsDir });
});

describe('resolveTurnContext workdir scope', () => {
  it('populates workdir, policy, and prompt section when the chat row is bound', async () => {
    const context = await resolveTurnContext(
      { chatId, userId: user.id, prompt: 'Hello', model: MODEL_ID },
      getDb()
    );

    expect(context.workdir).toBe(boundWorkdir);
    expect(context.workdirPolicy).toEqual({ root: boundWorkdir, restricted: true });
    expect(context.effectiveSystemPrompt).toContain(`Working directory:\n${boundWorkdir}`);
    expect(context.effectiveSystemPrompt).toContain(WORKDIR_RESTRICTED_PROMPT_LINE);
  });
});

describe('resolveTurnContext agent resolution', () => {
  it('runs the persisted runner agent when the request names none', async () => {
    await getDb()
      .updateTable('chats')
      .set({ runnerAgentId: 'explore' })
      .where('id', '=', chatId)
      .execute();

    const context = await resolveTurnContext(
      { chatId, userId: user.id, prompt: 'Hello', model: MODEL_ID },
      getDb()
    );

    expect(context.agentRuntime.profile.id).toBe('explore');
  });

  it('lets an explicit request agent override the persisted runner', async () => {
    await getDb()
      .updateTable('chats')
      .set({ runnerAgentId: 'explore' })
      .where('id', '=', chatId)
      .execute();

    const context = await resolveTurnContext(
      { chatId, userId: user.id, prompt: 'Hello', model: MODEL_ID, agentId: 'default' },
      getDb()
    );

    expect(context.agentRuntime.profile.id).toBe('default');
  });
});
