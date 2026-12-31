import { getDb } from '../../src/db/database';
import { updateAgentProfile } from '../../src/modules/agents/application/agent-settings-service';

/** Lets the built-in default agent use every tool. */
export async function allowAllToolsForDefaultAgent(userId: string): Promise<void> {
  await updateAgentProfile(getDb(), userId, 'default', {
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

/** Pins (or, with `undefined`, unpins) the model on a user's Explore subagent. */
export async function pinExploreSubagentModel(
  userId: string,
  subagentId: string,
  model: string | undefined
): Promise<void> {
  await updateAgentProfile(getDb(), userId, subagentId, {
    name: 'Explore',
    description: 'Bounded research.',
    role: 'subagent',
    systemPrompt: 'Explore.',
    ...(model ? { model } : {}),
    toolNames: [],
    toolsEnabled: false,
    subagentIds: [],
    metadata: {},
  });
}
