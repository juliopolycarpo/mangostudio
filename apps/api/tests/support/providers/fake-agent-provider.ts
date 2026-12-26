/**
 * A provider whose agent turns are written by the test, and the hook that puts a fake in place of
 * a real provider for one test.
 */

import { afterEach } from 'bun:test';

import type { ProviderType } from '@mangostudio/shared/types';

import {
  getProvider,
  invalidateProviderRoutingCache,
  registerProvider,
} from '../../../src/services/providers/core/provider-registry';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
  ModelInfo,
} from '../../../src/services/providers/types';

/** The events of one agent turn. `round` counts this provider's turns from 1. */
type ScriptedTurn = (
  request: AgentTurnRequest,
  round: number
) => Iterable<AgentEvent> | AsyncIterable<AgentEvent>;

/**
 * Plays `script` for every agent turn and records the requests. It lists no models, answers a
 * plain text call with an empty reply and passes every healthcheck: a test that needs more than an
 * agent turn wants its own fake.
 *
 * @example
 * const provider = new FakeAgentProvider(function* (request, round) {
 *   if (round > 1) return yield* reply('done');
 *   yield* toolCall('call-1', 'read_file', { path: 'a.txt' });
 *   yield { type: 'turn_completed' };
 * });
 */
export class FakeAgentProvider implements AIProvider {
  readonly requests: AgentTurnRequest[] = [];

  constructor(
    private readonly script: ScriptedTurn,
    readonly providerType: ProviderType = 'openai-compatible'
  ) {}

  async *generateAgentTurnStream(request: AgentTurnRequest): AsyncIterable<AgentEvent> {
    this.requests.push(request);
    yield* this.script(request, this.requests.length);
  }

  generateText(): Promise<{ text: string }> {
    return Promise.resolve({ text: '' });
  }

  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve([]);
  }

  healthcheck(): Promise<void> {
    return Promise.resolve();
  }
}

/** The two events a provider sends for one complete tool call. */
export function* toolCall(
  callId: string,
  name: string,
  args: Record<string, unknown>
): Iterable<AgentEvent> {
  yield { type: 'tool_call_started', callId, name };
  yield { type: 'tool_call_completed', callId, name, arguments: JSON.stringify(args) };
}

/** The events of a turn that answers with `text` and ends. */
export function* reply(text: string): Iterable<AgentEvent> {
  yield { type: 'assistant_text_delta', text };
  yield { type: 'turn_completed' };
}

/**
 * Returns `install(provider)`, which registers a fake over the real provider of its type. After
 * each test the providers found before the first install come back, however many were installed.
 *
 * @example
 * const installProvider = useProviderOverride();
 * it('answers', () => installProvider(new FakeAgentProvider(script)));
 */
export function useProviderOverride(): (provider: AIProvider) => void {
  const originals = new Map<ProviderType, AIProvider>();

  afterEach(() => {
    for (const original of originals.values()) registerProvider(original);
    originals.clear();
    invalidateProviderRoutingCache();
  });

  return (provider) => {
    const type = provider.providerType;
    if (!originals.has(type)) originals.set(type, getProvider(type));
    registerProvider(provider);
  };
}
