import { describe, expect, it } from 'bun:test';

import type { ProviderType } from '@mangostudio/shared/types';

import {
  getProvider,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import type { AIProvider } from '../../../../src/services/providers/types';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

let providerTypeCounter = 0;

function createTestProviderType(label: string): ProviderType {
  providerTypeCounter += 1;
  return `test-${label}-${providerTypeCounter}` as ProviderType;
}

function makeStubProvider(type: ProviderType): AIProvider {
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
  };
}

describe('provider registry', () => {
  it('registers and retrieves a provider by type', () => {
    const providerType = createTestProviderType('lookup');
    const stub = makeStubProvider(providerType);
    registerProvider(stub);
    expect(getProvider(providerType)).toBe(stub);
  });

  it('throws when a provider has not been registered', () => {
    const providerType = createTestProviderType('missing');
    expect(() => getProvider(providerType)).toThrow(
      `AI provider '${providerType}' is not registered.`
    );
  });

  it('replaces an existing registration when the same type is re-registered', () => {
    const providerType = createTestProviderType('replace');
    const first = makeStubProvider(providerType);
    const second = makeStubProvider(providerType);
    registerProvider(first);
    registerProvider(second);
    expect(getProvider(providerType)).toBe(second);
  });
});
