/**
 * Which agents a turn may delegate to, and the `<available-subagents>` prompt
 * section that tells the model. It sits in the system prompt next to the skills
 * section rather than in the tool's description: tool definitions come first in a
 * provider's prompt cache, so a change to them would invalidate the whole prefix.
 */

import type { AgentProfile } from '@mangostudio/shared/agents';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { DELEGATE_TO_AGENT_TOOL_NAME } from '../../../services/tools/builtin/delegate-to-agent';
import { listTurnAgentProfiles } from './agent-settings-service';

const MAX_LISTED_SUBAGENTS = 32;
const MAX_DESCRIPTION_CHARS = 512;

const SUBAGENTS_INSTRUCTION =
  'You may delegate to these agents with the `delegate_to_agent` tool, passing the id as ' +
  '`agentId`. No other id is accepted.';

/**
 * The agents `parent` allows that exist and can run as a subagent, by id.
 * // Usage: const allowed = await listDelegableAgents(db, userId, parentProfile);
 */
export async function listDelegableAgents(
  db: Kysely<Database>,
  userId: string,
  parent: AgentProfile
): Promise<AgentProfile[]> {
  if (parent.subagentIds.length === 0) return [];
  const allowed = new Set<string>(parent.subagentIds);
  const agents = await listTurnAgentProfiles(db, userId);
  return agents
    .filter((agent) => allowed.has(agent.id))
    .filter((agent) => agent.role === 'subagent' || agent.role === 'both')
    .sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Appends the section when the turn has the delegate tool and at least one agent
 * to use it on.
 * // Usage: prompt = await appendSubagentsPromptSection(db, userId, prompt, profile, allowedToolNames);
 */
export async function appendSubagentsPromptSection(
  db: Kysely<Database>,
  userId: string,
  systemPrompt: string | undefined,
  parent: AgentProfile,
  allowedToolNames: ReadonlySet<string>
): Promise<string | undefined> {
  if (!allowedToolNames.has(DELEGATE_TO_AGENT_TOOL_NAME)) return systemPrompt;
  const agents = await listDelegableAgents(db, userId, parent);
  if (agents.length === 0) return systemPrompt;

  const lines = agents.slice(0, MAX_LISTED_SUBAGENTS).map((agent) => {
    const description = agent.description.replaceAll(/\s+/g, ' ').trim();
    const clamped =
      description.length <= MAX_DESCRIPTION_CHARS
        ? description
        : `${description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
    return clamped ? `- ${agent.id} — ${clamped}` : `- ${agent.id}`;
  });
  const section = [
    '<available-subagents>',
    SUBAGENTS_INSTRUCTION,
    ...lines,
    '</available-subagents>',
  ].join('\n');
  return systemPrompt ? `${systemPrompt}\n\n${section}` : section;
}
