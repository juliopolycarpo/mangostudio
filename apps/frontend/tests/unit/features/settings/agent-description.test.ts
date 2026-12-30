import { describe, expect, it } from 'bun:test';

import {
  type AgentProfile,
  BUILT_IN_DEFAULT_AGENT,
  BUILT_IN_EXPLORE_AGENT,
} from '@mangostudio/shared/agents';
import { en, ptBR } from '@mangostudio/shared/i18n';

import { agentDescription } from '@/features/settings/agents/agent-description';

const SHIPPED = [BUILT_IN_DEFAULT_AGENT, BUILT_IN_EXPLORE_AGENT];

describe('agentDescription', () => {
  it.each(SHIPPED)('says what $id is in Portuguese, and in English what the hub sends', (agent) => {
    const portuguese = agentDescription(agent, ptBR.settings.agents);

    expect(portuguese).toBeTruthy();
    expect(portuguese).not.toBe(agent.description);
    expect(agentDescription(agent, en.settings.agents)).toBe(agent.description);
  });

  it.each([
    ['a built-in agent the user changed', { ...BUILT_IN_DEFAULT_AGENT, description: 'Mine' }],
    ['a user agent', { ...BUILT_IN_DEFAULT_AGENT, id: 'user:mine' } as AgentProfile],
  ])('keeps the stored text of %s', (_case, agent) => {
    expect(agentDescription(agent, ptBR.settings.agents)).toBe(agent.description);
  });
});
