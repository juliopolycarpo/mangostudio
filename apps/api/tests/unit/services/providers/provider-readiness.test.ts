import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import {
  healthcheckProviderConnection,
  warmProviderForRequest,
} from '../../../../src/services/providers/core/provider-readiness';
import {
  clearRegistry,
  getProvider,
  listRegisteredProviderTypes,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import type {
  AIProvider,
  ProviderHealthcheckRequest,
} from '../../../../src/services/providers/types';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

const moduleSnapshot: AIProvider[] = listRegisteredProviderTypes().map((type) => getProvider(type));

function makeStubProvider(
  type: 'gemini' | 'openai-compatible' | 'anthropic' | 'deepseek' | 'openai',
  overrides: Partial<AIProvider> = {}
): AIProvider {
  return {
    providerType: type,
    generateText() {
      return Promise.resolve({ text: 'stub' });
    },
    listModels() {
      return Promise.resolve([]);
    },
    generateAgentTurnStream: refuseAgentTurn,
    healthcheck() {
      return Promise.resolve();
    },
    ...overrides,
  };
}

describe('provider readiness', () => {
  beforeEach(() => {
    clearRegistry();
    for (const provider of moduleSnapshot) {
      registerProvider(provider);
    }
  });

  afterEach(() => {
    clearRegistry();
    for (const provider of moduleSnapshot) {
      registerProvider(provider);
    }
  });

  it('forwards warmup requests to the provider strategy', async () => {
    const warmup = mock(() => Promise.resolve());
    registerProvider(makeStubProvider('gemini', { warmup }));

    await warmProviderForRequest('gemini', {
      userId: 'user-1',
      modelName: 'gemini-2.5-flash',
    });

    expect(warmup).toHaveBeenCalledWith({
      userId: 'user-1',
      modelName: 'gemini-2.5-flash',
    });
  });

  it('swallows warmup failures so runtime requests can continue', async () => {
    registerProvider(
      makeStubProvider('gemini', {
        warmup: () => Promise.reject(new Error('transient warmup failure')),
      })
    );

    const result = await warmProviderForRequest('gemini', {
      userId: 'user-1',
      modelName: 'gemini-2.5-flash',
    });

    expect(result).toBeUndefined();
  });

  it('passes the trimmed key and the auth context to the provider healthcheck', async () => {
    const healthcheck = mock((_request: ProviderHealthcheckRequest) => Promise.resolve());
    registerProvider(makeStubProvider('openai', { healthcheck }));

    await healthcheckProviderConnection('openai', {
      apiKey: '  sk-test\n',
      organizationId: 'org-1',
      projectId: 'proj-1',
    });

    expect(healthcheck).toHaveBeenCalledWith({
      apiKey: 'sk-test',
      organizationId: 'org-1',
      projectId: 'proj-1',
    });
  });

  it('refuses a blank key before it reaches the provider', async () => {
    const healthcheck = mock((_request: ProviderHealthcheckRequest) => Promise.resolve());
    registerProvider(makeStubProvider('anthropic', { healthcheck }));

    await expect(healthcheckProviderConnection('anthropic', { apiKey: '  ' })).rejects.toThrow(
      'anthropic healthcheck requires an API key.'
    );
    expect(healthcheck).not.toHaveBeenCalled();
  });
});
