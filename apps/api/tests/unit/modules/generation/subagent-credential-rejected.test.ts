/**
 * A subagent whose connector still exists but whose key the provider rejects
 * (HTTP 401 or 403) must fail with one typed code that names the agent, the model
 * and the connector to fix, whichever provider it runs on. Before this the parent
 * received the provider's own text under the generic FAILED code.
 */
import { afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import type { MultiAgentSettings } from '@mangostudio/shared/app-settings';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import { updateAgentProfile } from '../../../../src/modules/agents/application/agent-settings-service';
import {
  runSubagentTurn,
  type SubagentRuntimeInput,
} from '../../../../src/modules/generation/application/subagent-runner';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import {
  KEY_REJECTING_PROVIDER_TYPES,
  KeyRejectingProviderFake,
  UPSTREAM_REJECTION_TEXT,
} from '../../../support/providers/key-rejecting-providers';
import { runDelegationCall } from '../../../support/run-delegation-call';

const USER_ID = 'user-subagent-credential-rejected';
const PARENT_MODEL = 'parent-chat-model';
const PINNED_MODEL = 'pinned-subagent-model';
const PINNED_CONNECTOR_NAME = 'Team Revoked Key';
const PARENT_CONNECTOR_NAME = 'Parent Chat Key';
const SUBAGENT_ID = 'explore';
const CREDENTIAL_REJECTED_CODE = 'PROVIDER_CREDENTIAL_REJECTED';
const REJECTION_STATUSES = [401, 403] as const;

const SETTINGS: MultiAgentSettings = {
  enabled: true,
  traceVisibility: 'on',
  maxDepth: 2,
  maxSubagentCalls: 5,
  timeoutMs: 15_000,
  defaultMaxTurns: 2,
};

function delegationInput(): SubagentRuntimeInput {
  return {
    db: getDb(),
    userId: USER_ID,
    chatId: 'chat-subagent-credential-rejected',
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

const overrideProvider = useProviderOverride();

/** Registers the fake in place of the real adapter. */
function installProvider(fake: KeyRejectingProviderFake): void {
  overrideProvider(fake.asAIProvider());
}

beforeAll(async () => {
  await ensureTestUsers({
    id: USER_ID,
    name: 'Credential Rejected User',
    email: `${USER_ID}@mangostudio.test`,
  });
});

afterEach(async () => {
  await getDb().deleteFrom('secret_metadata').where('userId', '=', USER_ID).execute();
});

describe.each(KEY_REJECTING_PROVIDER_TYPES)(
  'subagent on %s with a rejected key',
  (providerType) => {
    async function connectPinnedModel(): Promise<void> {
      await insertTestConnector(USER_ID, {
        id: `${USER_ID}-${providerType}-pinned`,
        name: PINNED_CONNECTOR_NAME,
        provider: providerType,
        enabledModels: [PINNED_MODEL],
      });
      await pinSubagentModel(PINNED_MODEL);
    }

    it.each(REJECTION_STATUSES)(
      'fails with the credential-rejected code naming agent, model and connector on HTTP %d',
      async (status) => {
        installProvider(new KeyRejectingProviderFake(providerType, status));
        await connectPinnedModel();

        const result = await runSubagentTurn(delegationInput());

        expect(
          result.error?.code,
          `(${providerType} subagent result, HTTP ${status}): expected ${CREDENTIAL_REJECTED_CODE} | received ${result.error?.code} with message "${result.error?.message}"`
        ).toBe(CREDENTIAL_REJECTED_CODE);
        expect(result.status).toBe('failed');
        expect(result.error?.message).toContain(`"${SUBAGENT_ID}"`);
        expect(result.error?.message).toContain(`"${PINNED_MODEL}"`);
        expect(result.error?.message).toContain(`"${PINNED_CONNECTOR_NAME}"`);
        expect(result.error?.message).toContain(`HTTP ${status}`);
        expect(result.error?.message).toContain('Settings');
        // A 403 can mean the key lacks access to the model, not that it is bad.
        expect(result.error?.message).toContain('lack access to this model');
        expect(result.error?.message).not.toContain(UPSTREAM_REJECTION_TEXT);
        expect(result.summary).toBe(result.error?.message ?? '');
        expect(result.trace.error).toBe(result.error?.message);
      }
    );

    it('is delivered to the parent once, because a retry cannot fix a key', async () => {
      const fake = new KeyRejectingProviderFake(providerType, 401);
      installProvider(fake);
      await connectPinnedModel();

      const { execution, subagentCallCount } = await runDelegationCall(delegationInput());

      expect(subagentCallCount, `(${providerType} delegation attempts): expected 1`).toBe(1);
      expect(fake.requestCount, `(${providerType} provider requests): expected 1`).toBe(1);
      expect(execution.isError).toBe(true);
      expect(execution.result).toMatchObject({
        status: 'failed',
        error: expect.stringContaining(`"${PINNED_CONNECTOR_NAME}"`),
      });
    });
  }
);

describe('subagent on a 403 that is not about the key', () => {
  it('fails with the vendor explanation under the generic code, not as a key problem', async () => {
    installProvider(
      new KeyRejectingProviderFake('openai', 403, {
        code: 'unsupported_country_region_territory',
        message: 'Country, region, or territory not supported',
      })
    );
    await insertTestConnector(USER_ID, {
      id: `${USER_ID}-openai-region`,
      name: PINNED_CONNECTOR_NAME,
      provider: 'openai',
      enabledModels: [PINNED_MODEL],
    });
    await pinSubagentModel(PINNED_MODEL);

    const result = await runSubagentTurn(delegationInput());

    expect(
      result.error?.code,
      `(openai subagent result, HTTP 403 region block): expected FAILED | received ${result.error?.code} with message "${result.error?.message}"`
    ).toBe('FAILED');
    expect(result.error?.message).toContain('Country, region, or territory not supported');
  });
});

describe('subagent whose provider fails in its own words', () => {
  it.each([
    [
      'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
      'The connection to the model provider was lost. Try again.',
    ],
    ['Key sk-live-1234 refused', 'Key [key] refused'],
  ])('tells the parent of "%s" as the chat does', async (vendorText, expected) => {
    const provider = new KeyRejectingProviderFake('openai', 401).asAIProvider();
    overrideProvider({
      ...provider,
      generateAgentTurnStream: async function* () {
        await Promise.resolve();
        yield { type: 'turn_error', error: vendorText };
      },
    });
    await insertTestConnector(USER_ID, {
      id: `${USER_ID}-openai-wording`,
      name: PINNED_CONNECTOR_NAME,
      provider: 'openai',
      enabledModels: [PINNED_MODEL],
    });
    await pinSubagentModel(PINNED_MODEL);

    const result = await runSubagentTurn(delegationInput());

    expect(result.error).toEqual({ code: 'FAILED', message: expected });
    expect(result.summary).toBe(expected);
  });
});

/**
 * Names the connector from the database after the provider already failed. That
 * lookup is best effort: when it throws, the user still needs to hear that the
 * key was rejected.
 */
describe('subagent when the connector lookup fails', () => {
  /** Delegates to the real database, except that every read of connector metadata throws. */
  function dbFailingOnConnectorLookup(): SubagentRuntimeInput['db'] {
    const real = getDb();
    return new Proxy(real, {
      get(target, property, receiver) {
        if (property === 'selectFrom') {
          return (table: string, ...rest: unknown[]) => {
            if (table === 'secret_metadata') {
              throw new Error('connector lookup unavailable: secret_metadata read failed');
            }
            return (target.selectFrom as (...args: unknown[]) => unknown)(table, ...rest);
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  it('keeps the credential-rejected code and names no connector', async () => {
    installProvider(new KeyRejectingProviderFake('anthropic', 401));
    await insertTestConnector(USER_ID, {
      id: `${USER_ID}-anthropic-lookup`,
      name: PINNED_CONNECTOR_NAME,
      provider: 'anthropic',
      enabledModels: [PINNED_MODEL],
    });
    await pinSubagentModel(PINNED_MODEL);

    const result = await runSubagentTurn({
      ...delegationInput(),
      db: dbFailingOnConnectorLookup(),
    });

    expect(
      result.error?.code,
      `(subagent result with a failing connector lookup): expected ${CREDENTIAL_REJECTED_CODE} | received ${result.error?.code} with message "${result.error?.message}"`
    ).toBe(CREDENTIAL_REJECTED_CODE);
    expect(result.error?.message).toContain(`"${SUBAGENT_ID}"`);
    expect(result.error?.message).toContain(`"${PINNED_MODEL}"`);
    expect(result.error?.message).toContain('its connector');
    expect(result.error?.message).not.toContain(PINNED_CONNECTOR_NAME);
  });
});

describe('subagent that inherits the parent model', () => {
  it('names the connector serving the parent model', async () => {
    installProvider(new KeyRejectingProviderFake('anthropic', 401));
    await insertTestConnector(USER_ID, {
      id: `${USER_ID}-parent`,
      name: PARENT_CONNECTOR_NAME,
      provider: 'anthropic',
      enabledModels: [PARENT_MODEL],
    });
    await insertTestConnector(USER_ID, {
      id: `${USER_ID}-unrelated`,
      name: 'Unrelated Key',
      provider: 'anthropic',
      enabledModels: ['another-model'],
    });
    await pinSubagentModel(undefined);

    const result = await runSubagentTurn(delegationInput());

    expect(result.error?.code).toBe(CREDENTIAL_REJECTED_CODE);
    expect(result.error?.message).toContain(`"${PARENT_MODEL}"`);
    expect(result.error?.message).toContain(`"${PARENT_CONNECTOR_NAME}"`);
    expect(result.error?.message).not.toContain('Unrelated Key');
  });
});
