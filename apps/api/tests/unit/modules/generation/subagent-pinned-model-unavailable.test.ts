/**
 * A subagent pinned to a model keeps that pin after the connector serving it is
 * revoked or removed. The delegation must fail with a typed error that names the
 * agent and the model, reach the parent as a result it can recover from, and never
 * run the task on another provider's model behind the user's back.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import type { MultiAgentSettings } from '@mangostudio/shared/app-settings';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import { updateAgentProfile } from '../../../../src/modules/agents/application/agent-settings-service';
import {
  runSubagentTurn,
  type SubagentRuntimeInput,
} from '../../../../src/modules/generation/application/subagent-runner';
import { SUBAGENT_MODEL_UNAVAILABLE_CODE } from '../../../../src/modules/generation/application/subagent-turn-types';
import { invalidateProviderRoutingCache } from '../../../../src/services/providers/core/provider-registry';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';
import {
  FakeAgentProvider,
  reply,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';
import { runDelegationCall } from '../../../support/run-delegation-call';

const USER_ID = 'user-subagent-pinned-model-unavailable';
const PARENT_MODEL = 'parent-chat-model';
const PINNED_MODEL = 'pinned-subagent-model';
const SUBAGENT_ID = 'explore';

const installProvider = useProviderOverride();

const SETTINGS: MultiAgentSettings = {
  enabled: true,
  traceVisibility: 'full',
  maxDepth: 2,
  maxSubagentCalls: 5,
  timeoutMs: 15_000,
  defaultMaxTurns: 2,
};

function delegationInput(): SubagentRuntimeInput {
  return {
    db: getDb(),
    userId: USER_ID,
    chatId: 'chat-subagent-pinned-model',
    environmentId: LOCAL_ENVIRONMENT_ID,
    parentAgentProfile: { ...BUILT_IN_DEFAULT_AGENT, subagentIds: [SUBAGENT_ID] },
    parentModelName: PARENT_MODEL,
    settings: SETTINGS,
    request: { agentId: SUBAGENT_ID, task: 'Look at the shared boundary.' },
    depth: 0,
  };
}

/** Pins (or, with `undefined`, unpins) the model on the built-in Explore agent. */
async function pinSubagentModel(model: string | undefined): Promise<void> {
  await updateAgentProfile(getDb(), USER_ID, SUBAGENT_ID, {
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

/** Removes a connector the way `removeConnector` does: row gone, routing cache dropped. */
async function revokeConnector(connectorId: string): Promise<void> {
  await getDb().deleteFrom('secret_metadata').where('id', '=', connectorId).execute();
  invalidateProviderRoutingCache(USER_ID);
}

/** Both models route to it, and it answers with the model it was asked to run. */
let provider: FakeAgentProvider;
let pinnedConnectorId: string;

/**
 * Every model the agent stream was asked to run, so a test can tell "failed before
 * running" apart from "ran on the wrong model and failed anyway".
 */
function requestedModels(): string[] {
  return provider.requests.map(({ modelName }) => modelName);
}

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Pinned Model User',
    email: `${USER_ID}@mangostudio.test`,
  });
});

beforeEach(async () => {
  provider = new FakeAgentProvider(({ modelName }) => reply(`ran on ${modelName}`));
  installProvider(provider);
  await insertTestConnector(USER_ID, {
    id: `${USER_ID}-parent-connector`,
    enabledModels: [PARENT_MODEL],
  });
  pinnedConnectorId = `${USER_ID}-pinned-connector`;
  await insertTestConnector(USER_ID, { id: pinnedConnectorId, enabledModels: [PINNED_MODEL] });
  await pinSubagentModel(PINNED_MODEL);
});

afterEach(async () => {
  await getDb().deleteFrom('secret_metadata').where('userId', '=', USER_ID).execute();
  invalidateProviderRoutingCache(USER_ID);
});

describe('subagent pinned to a model whose connector was revoked', () => {
  it('runs on the pinned model while its connector exists', async () => {
    const result = await runSubagentTurn(delegationInput());

    expect(
      { status: result.status, summary: result.summary },
      '(subagent with a live pinned connector): expected status completed on the pinned model'
    ).toEqual({ status: 'completed', summary: `ran on ${PINNED_MODEL}` });
    expect(requestedModels()).toEqual([PINNED_MODEL]);
  });

  it('fails with a typed error naming the agent and the pinned model', async () => {
    await revokeConnector(pinnedConnectorId);

    const result = await runSubagentTurn(delegationInput());

    expect(
      result.error?.code,
      `(subagent result error code): expected ${SUBAGENT_MODEL_UNAVAILABLE_CODE} | received ${result.error?.code} with message "${result.error?.message}"`
    ).toBe(SUBAGENT_MODEL_UNAVAILABLE_CODE);
    expect(result.status).toBe('failed');
    expect(result.error?.message).toContain(`"${SUBAGENT_ID}"`);
    expect(result.error?.message).toContain(`"${PINNED_MODEL}"`);
    expect(result.error?.message).toContain('Settings');
    expect(result.error?.message).not.toContain('[registry]');
    expect(result.summary).toBe(result.error?.message ?? '');
    expect(result.trace.error).toBe(result.error?.message);
  });

  it('does not fall back to the parent model, which still has a connector', async () => {
    await revokeConnector(pinnedConnectorId);

    await runSubagentTurn(delegationInput());

    expect(
      requestedModels(),
      '(models the provider was asked to run): expected none after the pinned connector was revoked'
    ).toEqual([]);
  });

  it('reports the revocation on the next delegation after a successful one', async () => {
    const before = await runSubagentTurn(delegationInput());
    await revokeConnector(pinnedConnectorId);
    const after = await runSubagentTurn(delegationInput());

    expect(before.status).toBe('completed');
    expect(after.error?.code).toBe(SUBAGENT_MODEL_UNAVAILABLE_CODE);
    expect(requestedModels()).toEqual([PINNED_MODEL]);
  });

  it('is a result the parent can recover from, delivered once without retries', async () => {
    await revokeConnector(pinnedConnectorId);

    const { execution, subagentCallCount } = await runDelegationCall(delegationInput());

    expect(
      subagentCallCount,
      '(delegation attempts): expected 1, retries cannot restore a connector'
    ).toBe(1);
    expect(execution.isError).toBe(true);
    expect(execution.result).toMatchObject({
      status: 'failed',
      error: expect.stringContaining(PINNED_MODEL),
    });
  });

  it('leaves an unpinned subagent on the parent model', async () => {
    await pinSubagentModel(undefined);
    await revokeConnector(pinnedConnectorId);

    const result = await runSubagentTurn(delegationInput());

    expect(result.status).toBe('completed');
    expect(requestedModels()).toEqual([PARENT_MODEL]);
  });
});
