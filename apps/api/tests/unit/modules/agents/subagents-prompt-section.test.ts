import { beforeAll, describe, expect, it } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import { appendSubagentsPromptSection } from '../../../../src/modules/agents/application/subagents-prompt-section';
import { ensureTestUsers } from '../../../support/factories';
import { runDelegationCall } from '../../../support/run-delegation-call';

const USER_ID = 'user-subagents-prompt-section';
const DELEGATE = new Set(['delegate_to_agent']);

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Subagents Section User',
    email: `${USER_ID}@mangostudio.test`,
  });
});

function parent(subagentIds: typeof BUILT_IN_DEFAULT_AGENT.subagentIds) {
  return { ...BUILT_IN_DEFAULT_AGENT, subagentIds };
}

describe('appendSubagentsPromptSection', () => {
  it('lists the id and description of each agent the parent may use', async () => {
    const prompt = await appendSubagentsPromptSection(
      getDb(),
      USER_ID,
      'Base prompt',
      parent(['explore', 'user:deleted']),
      DELEGATE
    );

    expect(prompt).toStartWith('Base prompt\n\n<available-subagents>');
    expect(prompt).toContain('\n- explore — ');
    expect(prompt).not.toContain('user:deleted');
  });

  it('adds nothing without the delegate tool or without a usable agent', async () => {
    const add = (ids: Parameters<typeof parent>[0], tools: Set<string>) =>
      appendSubagentsPromptSection(getDb(), USER_ID, 'Base prompt', parent(ids), tools);

    expect(await add(['explore'], new Set())).toBe('Base prompt');
    expect(await add(['user:deleted'], DELEGATE)).toBe('Base prompt');
    expect(await add([], DELEGATE)).toBe('Base prompt');
  });
});

describe('a refused delegation', () => {
  it('names the ids the model may use', async () => {
    const { execution } = await runDelegationCall({
      db: getDb(),
      userId: USER_ID,
      chatId: 'chat-subagents-refusal',
      environmentId: LOCAL_ENVIRONMENT_ID,
      parentAgentProfile: parent(['explore']),
      parentModelName: 'parent-chat-model',
      settings: {
        enabled: true,
        traceVisibility: 'on',
        maxDepth: 2,
        maxSubagentCalls: 5,
        timeoutMs: 15_000,
        defaultMaxTurns: 2,
      },
      request: { agentId: 'user:researcher', task: 'Look.' },
      depth: 0,
    });

    expect(execution.result).toEqual({
      error:
        'Agent "user:researcher" does not exist. It may have been deleted. Allowed subagent ids: explore.',
    });
  });
});
