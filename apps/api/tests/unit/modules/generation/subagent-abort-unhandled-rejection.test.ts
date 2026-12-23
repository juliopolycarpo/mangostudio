/**
 * Stop can land while a delegation is still loading the target agent's profile.
 * The hub has no `unhandledRejection` handler, so a promise left behind by that
 * early exit ends the process: the run must settle as `aborted`, start no model
 * call, and leave nothing that rejects later.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import { updateAgentProfile } from '../../../../src/modules/agents/application/agent-settings-service';
import {
  runSubagentTurn,
  type SubagentRuntimeInput,
} from '../../../../src/modules/generation/application/subagent-runner';
import {
  getProvider,
  invalidateProviderRoutingCache,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
} from '../../../../src/services/providers/types';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';

const USER_ID = 'user-subagent-abort-lookup';
const MODEL = 'subagent-abort-model';
const SUBAGENT_ID = 'explore';
const TIMEOUT_MS = 40;

/** Counts model calls and never answers one, whatever its signal says. */
class SilentProvider implements AIProvider {
  readonly providerType = 'openai-compatible' as const;
  modelCallCount = 0;

  generateText: AIProvider['generateText'] = () => Promise.resolve({ text: '' });
  listModels: AIProvider['listModels'] = () => Promise.resolve([]);
  validateApiKey: AIProvider['validateApiKey'] = () => Promise.resolve();
  resolveApiKey: AIProvider['resolveApiKey'] = () => Promise.resolve('fake-api-key');

  generateAgentTurnStream = (_request: AgentTurnRequest): AsyncIterable<AgentEvent> => {
    this.modelCallCount += 1;
    return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }) };
  };
}

function delegationInput(signal: AbortSignal): SubagentRuntimeInput {
  return {
    db: getDb(),
    userId: USER_ID,
    chatId: 'chat-subagent-abort-lookup',
    environmentId: LOCAL_ENVIRONMENT_ID,
    parentAgentProfile: { ...BUILT_IN_DEFAULT_AGENT, subagentIds: [SUBAGENT_ID] },
    parentModelName: MODEL,
    settings: {
      enabled: true,
      traceVisibility: 'full',
      maxDepth: 2,
      maxSubagentCalls: 5,
      timeoutMs: TIMEOUT_MS,
      defaultMaxTurns: 2,
    },
    request: { agentId: SUBAGENT_ID, task: 'Look at the shared boundary.' },
    depth: 0,
    signal,
  };
}

let previousProvider: AIProvider;
let provider: SilentProvider;
let unhandled: unknown[];
const recordUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Subagent Abort User',
    email: `${USER_ID}@mangostudio.test`,
  });
  // Without tools the child reaches the model without a runtime connection.
  await updateAgentProfile(getDb(), USER_ID, SUBAGENT_ID, {
    name: 'Explore',
    description: 'Bounded research.',
    role: 'subagent',
    systemPrompt: 'Explore.',
    toolNames: [],
    toolsEnabled: false,
    subagentIds: [],
    metadata: {},
  });
});

beforeEach(async () => {
  unhandled = [];
  process.on('unhandledRejection', recordUnhandled);
  previousProvider = getProvider('openai-compatible');
  provider = new SilentProvider();
  registerProvider(provider);
  await insertTestConnector(USER_ID, { id: `${USER_ID}-connector`, enabledModels: [MODEL] });
});

afterEach(async () => {
  process.off('unhandledRejection', recordUnhandled);
  registerProvider(previousProvider);
  await getDb().deleteFrom('secret_metadata').where('userId', '=', USER_ID).execute();
  invalidateProviderRoutingCache(USER_ID);
});

describe('subagent stop and deadline', () => {
  it('settles as aborted and leaves no rejection behind when Stop lands during the profile lookup', async () => {
    const stop = new AbortController();
    const run = runSubagentTurn(delegationInput(stop.signal));
    stop.abort();
    const result = await run;
    // Outlive the deadline: a timer nobody cleared would reject here.
    await Bun.sleep(TIMEOUT_MS * 3);

    expect(result.status).toBe('aborted');
    expect(
      unhandled,
      '(subagent stopped during profile lookup): expected no unhandled rejection'
    ).toEqual([]);
    expect(provider.modelCallCount).toBe(0);
  });

  it('gives up on a child that ignores its abort signal once the deadline passes', async () => {
    const result = await runSubagentTurn(delegationInput(new AbortController().signal));

    expect(result.status).toBe('timeout');
    expect(unhandled).toEqual([]);
  });
});
