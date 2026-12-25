/**
 * Agent ids. Kept apart from `profile.ts`, which reads and writes agent files: the chat page
 * checks an id in its first load and needs nothing else from there.
 */

import type { AgentId, BuiltInAgentId } from './schemas';

const BUILT_IN_AGENT_IDS = ['default', 'explore'] as const satisfies readonly BuiltInAgentId[];
const USER_AGENT_ID_PATTERN = /^user:[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** // Usage: isAgentId('user:code-review') // → true */
export function isAgentId(value: unknown): value is AgentId {
  return (
    typeof value === 'string' && (isBuiltInAgentId(value) || USER_AGENT_ID_PATTERN.test(value))
  );
}

export function isBuiltInAgentId(value: string): value is BuiltInAgentId {
  return BUILT_IN_AGENT_IDS.some((agentId) => agentId === value);
}
