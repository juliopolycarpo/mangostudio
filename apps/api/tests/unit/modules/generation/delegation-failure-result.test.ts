/**
 * A delegation that cannot run is an answer for the parent model, not a crashed
 * turn, and it is final: the model gets the reason once and decides what to do.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import * as agentSettings from '../../../../src/modules/agents/application/agent-settings-service';
import type { SubagentRuntimeInput } from '../../../../src/modules/generation/application/subagent-runner';
import { isSubagentRunResult } from '../../../../src/modules/generation/application/subagent-turn-types';
import { ensureTestUsers } from '../../../support/factories';
import { runDelegationCall } from '../../../support/run-delegation-call';

const USER_ID = 'user-delegation-failure';
const DELETED_AGENT_ID = 'user:deleted-researcher';

function delegationInput(overrides: Partial<SubagentRuntimeInput> = {}): SubagentRuntimeInput {
  return {
    db: getDb(),
    userId: USER_ID,
    chatId: 'chat-delegation-failure',
    environmentId: LOCAL_ENVIRONMENT_ID,
    parentAgentProfile: { ...BUILT_IN_DEFAULT_AGENT, subagentIds: [DELETED_AGENT_ID] },
    parentModelName: 'parent-chat-model',
    settings: {
      enabled: true,
      traceVisibility: 'on',
      maxDepth: 2,
      maxSubagentCalls: 5,
      timeoutMs: 15_000,
      defaultMaxTurns: 2,
    },
    request: { agentId: DELETED_AGENT_ID, task: 'Look at the shared boundary.' },
    depth: 0,
    ...overrides,
  };
}

let lookupSpy: ReturnType<typeof spyOn<typeof agentSettings, 'getAgentProfile'>> | undefined;

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Delegation Failure User',
    email: `${USER_ID}@mangostudio.test`,
  });
});

afterEach(() => {
  lookupSpy?.mockRestore();
  lookupSpy = undefined;
});

describe('a delegation that fails before the subagent runs', () => {
  it('tells the model which agent is gone, after one lookup', async () => {
    lookupSpy = spyOn(agentSettings, 'getAgentProfile');

    const { execution, subagentCallCount } = await runDelegationCall(delegationInput());

    expect(execution.isError).toBe(true);
    expect(execution.result).toEqual({
      error: `Agent "${DELETED_AGENT_ID}" does not exist. It may have been deleted. This agent has no subagent it can delegate to.`,
    });
    expect(execution.execution.status).toBe('failed');
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    expect(subagentCallCount).toBe(1);
  });

  it('ends the card it opened as failed', async () => {
    const { execution, events } = await runDelegationCall(delegationInput());

    const opened = events.map((event) =>
      event.type === 'system_event' ? event.event : event.type
    );
    expect(opened).toContain('subagent_delegation_started');
    expect(events).toContainEqual({
      type: 'subagent_failed',
      callId: 'call-delegate',
      agentId: DELETED_AGENT_ID,
      error: (execution.result as { error: string }).error,
    });
  });

  it('passes on the reason when the lookup itself breaks', async () => {
    lookupSpy = spyOn(agentSettings, 'getAgentProfile').mockRejectedValue(
      new Error('database is locked')
    );

    const { execution } = await runDelegationCall(delegationInput());

    expect(execution.isError).toBe(true);
    expect(execution.result).toEqual({ error: 'database is locked' });
    expect(lookupSpy).toHaveBeenCalledTimes(1);
  });
});

describe('isSubagentRunResult', () => {
  it('accepts a run result and rejects other tool results', () => {
    const result = { agentId: 'explore', agentName: 'Explore', summary: 'Done.', trace: {} };

    expect(isSubagentRunResult(result)).toBe(true);
    expect(isSubagentRunResult({ ...result, trace: null })).toBe(false);
    expect(isSubagentRunResult({ ...result, summary: undefined })).toBe(false);
    for (const other of [undefined, null, 'text', 1, {}, []]) {
      expect(isSubagentRunResult(other), JSON.stringify(other)).toBe(false);
    }
  });
});
