import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getProvider } from '../../../src/services/providers/core/provider-registry';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
} from '../../../src/services/providers/types';
import {
  FakeAgentProvider,
  reply,
  toolCall,
  useProviderOverride,
} from '../../support/providers/fake-agent-provider';

const request = (modelName: string): AgentTurnRequest =>
  ({ userId: 'user-1', modelName }) as AgentTurnRequest;

async function playTurn(provider: FakeAgentProvider, modelName: string): Promise<AgentEvent[]> {
  return await Array.fromAsync(provider.generateAgentTurnStream(request(modelName)));
}

describe('FakeAgentProvider', () => {
  it('plays the script per round and records each request', async () => {
    const provider = new FakeAgentProvider(function* (_request, round) {
      if (round > 1) return yield* reply('done');
      yield* toolCall('call-1', 'read_file', { path: 'a.txt' });
      yield { type: 'turn_completed' };
    });

    expect(await playTurn(provider, 'first')).toEqual([
      { type: 'tool_call_started', callId: 'call-1', name: 'read_file' },
      {
        type: 'tool_call_completed',
        callId: 'call-1',
        name: 'read_file',
        arguments: '{"path":"a.txt"}',
      },
      { type: 'turn_completed' },
    ]);
    expect(await playTurn(provider, 'second')).toEqual([
      { type: 'assistant_text_delta', text: 'done' },
      { type: 'turn_completed' },
    ]);
    expect(provider.requests.map(({ modelName }) => modelName)).toEqual(['first', 'second']);
  });

  it('accepts an async script', async () => {
    const provider = new FakeAgentProvider(async function* () {
      await Promise.resolve();
      yield { type: 'turn_completed' };
    });

    expect(await playTurn(provider, 'any')).toEqual([{ type: 'turn_completed' }]);
  });
});

/** Hooks of one scope run in registration order: the last `afterEach` sees the restored registry. */
describe('useProviderOverride', () => {
  let originals: AIProvider[];

  beforeEach(() => {
    originals = [getProvider('openai-compatible'), getProvider('openai')];
  });

  const installProvider = useProviderOverride();

  afterEach(() => {
    expect(getProvider('openai-compatible')).toBe(originals[0] as AIProvider);
    expect(getProvider('openai')).toBe(originals[1] as AIProvider);
  });

  it('restores the originals after two installs of one type and one of another', () => {
    const second = new FakeAgentProvider(() => []);
    const other = new FakeAgentProvider(() => [], 'openai');

    installProvider(new FakeAgentProvider(() => []));
    installProvider(second);
    installProvider(other);

    expect(getProvider('openai-compatible')).toBe(second);
    expect(getProvider('openai')).toBe(other);
  });
});
