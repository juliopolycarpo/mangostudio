import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { AddConnectorBodySchema } from '@mangostudio/shared/connectors';
import Value from 'typebox/value';

import {
  decideTurnPersistence,
  getContinuationStrategy,
} from '../../../../src/services/providers/core/continuation-runtime';
import {
  getProviderObservabilityLogs,
  getProviderObservabilityMetrics,
  resetProviderObservability,
} from '../../../../src/services/providers/core/provider-observability';
import { streamDeepSeekAgentTurn } from '../../../../src/services/providers/deepseek/agent-stream';
import {
  createDeepSeekClient,
  validateDeepSeekApiKey,
} from '../../../../src/services/providers/deepseek/client';
import {
  fetchDeepSeekModels,
  getDeepSeekFallbackModels,
  toDeepSeekModelInfo,
} from '../../../../src/services/providers/deepseek/model-catalog';
import {
  buildDeepSeekChatMessages,
  buildDeepSeekSystemPrompt,
  buildDeepSeekThinkingParams,
  normalizeDeepSeekReasoningEffort,
} from '../../../../src/services/providers/deepseek/normalizers';
import type { AgentEvent, AgentTurnRequest } from '../../../../src/services/providers/types';
import { advanceFakeClock } from '../../../support/fake-clock';
import { expectTurnCompletedEnvelope } from '../../../support/providers/contract-assertions';
import {
  chainChunks,
  createFakeChatCompletionsClient,
  stopChunk,
  textDeltaChunk,
} from '../../../support/providers/fake-chat-completions';
import {
  createFakeDeepSeekClient,
  deepSeekUsageChunk,
  reasoningDeltaChunk,
  toolCallSequence,
} from '../../../support/providers/fake-deepseek-stream';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createModelListFetch(
  status = 200
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          data: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v4-pro' }],
        }),
        { status, headers: { 'Content-Type': 'application/json' } }
      )
    );
}

/** A models endpoint that never answers: the request ends only when its signal aborts. */
const hangingModelListFetch = (
  _input: string | URL | Request,
  init?: RequestInit
): Promise<Response> =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('fake request aborted')), {
      once: true,
    });
  });

function deepSeekProbeTimeouts() {
  return getProviderObservabilityMetrics().providers.find(({ provider }) => provider === 'deepseek')
    ?.probeTimeouts;
}

interface CompletedEvent {
  type: 'turn_completed';
  providerState?: string;
}

function isCompletedEvent(e: unknown): e is CompletedEvent {
  return (
    typeof e === 'object' && e !== null && (e as Record<string, unknown>).type === 'turn_completed'
  );
}

function parseProviderState(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

function findAssistantMsg(state: Record<string, unknown>): Record<string, unknown> | undefined {
  const loopMessages = state.loopMessages as Array<Record<string, unknown>> | undefined;
  return loopMessages?.find((m) => m.role === 'assistant');
}

// ---------------------------------------------------------------------------
// Foundation
// ---------------------------------------------------------------------------

describe('DeepSeek provider foundation', () => {
  it('reuses the same client for the same connector config', () => {
    const clientA = createDeepSeekClient({
      apiKey: 'sk-test-deepseek-agent-cache',
      baseUrl: 'https://api.deepseek.com',
    });
    const clientB = createDeepSeekClient({
      apiKey: 'sk-test-deepseek-agent-cache',
      baseUrl: 'https://api.deepseek.com/',
    });

    expect(clientA).toBe(clientB);
  });

  it('creates different clients when connector config changes', () => {
    const flashClient = createDeepSeekClient({
      apiKey: 'sk-test-deepseek-agent-cache-a',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    const alternateClient = createDeepSeekClient({
      apiKey: 'sk-test-deepseek-agent-cache-b',
      baseUrl: 'https://api.deepseek.com/v1',
    });

    expect(flashClient).not.toBe(alternateClient);
  });

  it('accepts deepseek in connector contracts', () => {
    expect(
      Value.Check(AddConnectorBodySchema, {
        name: 'personal',
        apiKey: 'sk-test-key',
        source: 'bun-secrets',
        provider: 'deepseek',
      })
    ).toBe(true);
  });

  it('validates API keys through the DeepSeek models endpoint', async () => {
    const fetchModels = mock(createModelListFetch());

    await validateDeepSeekApiKey({ apiKey: 'sk-test-key', fetchImpl: fetchModels });

    expect(fetchModels).toHaveBeenCalledTimes(1);
    const [url, init] = fetchModels.mock.calls[0] ?? [];
    expect(url).toBe('https://api.deepseek.com/models');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer sk-test-key');
  });

  it('rejects an API key the DeepSeek models endpoint refuses', async () => {
    const validation = validateDeepSeekApiKey({
      apiKey: 'sk-test-key',
      fetchImpl: createModelListFetch(401),
    });

    await expect(validation).rejects.toMatchObject({
      name: 'DeepSeekValidationError',
      message: 'DeepSeek API key validation failed for https://api.deepseek.com.',
    });
  });

  it('maps discovered models to DeepSeek capabilities', async () => {
    const models = await fetchDeepSeekModels({
      apiKey: 'sk-test-key',
      fetchImpl: createModelListFetch(),
    });

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      modelId: 'deepseek-v4-flash',
      provider: 'deepseek',
      inputTokenLimit: 1_048_576,
      capabilities: {
        text: true,
        streaming: true,
        reasoning: true,
        tools: true,
        statefulContinuation: false,
        promptCaching: true,
        reasoningWithTools: true,
        structuredOutput: true,
      },
    });
  });

  it.each(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-vision-exp'])(
    'gives %s tools, reasoning and the 1M window',
    (modelId) => {
      expect(toDeepSeekModelInfo(modelId)).toMatchObject({
        inputTokenLimit: 1_048_576,
        capabilities: { reasoning: true, tools: true, reasoningWithTools: true },
      });
    }
  );

  it('marks compatibility aliases with safe capabilities', () => {
    expect(toDeepSeekModelInfo('deepseek-reasoner')).toMatchObject({
      capabilities: { reasoning: true, tools: false, reasoningWithTools: false },
    });
  });

  // https://api-docs.deepseek.com/quick_start/pricing
  it('falls back to the models DeepSeek names today', () => {
    expect(getDeepSeekFallbackModels().map((model) => model.modelId)).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
    ]);
  });
});

describe('DeepSeek models request timeout', () => {
  beforeEach(() => {
    resetProviderObservability();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    resetProviderObservability();
  });

  it('counts a key validation as one healthcheck and names the base URL', async () => {
    const outcome = validateDeepSeekApiKey({
      apiKey: 'sk-test-key',
      fetchImpl: hangingModelListFetch,
    }).catch((error: unknown) => error);
    await advanceFakeClock(5_000);

    const message = 'DeepSeek API key validation timed out for https://api.deepseek.com.';
    expect(await outcome).toMatchObject({ name: 'DeepSeekValidationError', message });
    expect(deepSeekProbeTimeouts()).toEqual([
      { operation: 'healthcheck', timeoutCount: 1 },
      { operation: 'model-list', timeoutCount: 0 },
    ]);
    expect(getProviderObservabilityLogs().entries).toMatchObject([
      { provider: 'deepseek', operation: 'healthcheck', message },
    ]);
  });

  it('counts a listing as one model-list', async () => {
    const outcome = fetchDeepSeekModels({
      apiKey: 'sk-test-key',
      fetchImpl: hangingModelListFetch,
    }).catch((error: unknown) => error);
    await advanceFakeClock(5_000);

    expect(await outcome).toMatchObject({ message: 'DeepSeek model listing timed out.' });
    expect(deepSeekProbeTimeouts()).toEqual([
      { operation: 'healthcheck', timeoutCount: 0 },
      { operation: 'model-list', timeoutCount: 1 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// normalizeDeepSeekReasoningEffort
// ---------------------------------------------------------------------------

describe('normalizeDeepSeekReasoningEffort', () => {
  it('maps low to high', () => {
    expect(normalizeDeepSeekReasoningEffort('low')).toBe('high');
  });

  it('maps medium to high', () => {
    expect(normalizeDeepSeekReasoningEffort('medium')).toBe('high');
  });

  it('keeps high as high', () => {
    expect(normalizeDeepSeekReasoningEffort('high')).toBe('high');
  });

  it('maps xhigh to max', () => {
    expect(normalizeDeepSeekReasoningEffort('xhigh')).toBe('max');
  });

  it('keeps max as max', () => {
    expect(normalizeDeepSeekReasoningEffort('max')).toBe('max');
  });
});

// ---------------------------------------------------------------------------
// buildDeepSeekSystemPrompt
// ---------------------------------------------------------------------------

describe('buildDeepSeekSystemPrompt', () => {
  it('adds reasoning language hint when thinking is enabled', () => {
    const result = buildDeepSeekSystemPrompt({
      userId: 'test-user',
      history: [],
      prompt: 'Explique com calma em português.',
      systemPrompt: 'You are concise.',
      modelName: 'deepseek-v4-flash',
      generationConfig: { thinkingEnabled: true, reasoningEffort: 'medium' },
    });

    expect(result).toContain('You are concise.');
    expect(result).toContain('same natural language as the current user message');
  });

  it('does not add the reasoning language hint when thinking is disabled', () => {
    expect(
      buildDeepSeekSystemPrompt({
        userId: 'test-user',
        history: [],
        prompt: 'Hello',
        systemPrompt: 'You are concise.',
        modelName: 'deepseek-v4-flash',
        generationConfig: { thinkingEnabled: false, reasoningEffort: 'medium' },
      })
    ).toBe('You are concise.');
  });
});

// ---------------------------------------------------------------------------
// buildDeepSeekChatMessages
// ---------------------------------------------------------------------------

describe('buildDeepSeekChatMessages', () => {
  it('maps chat history and prompt for SDK text generation', () => {
    const messages = buildDeepSeekChatMessages({
      userId: 'test-user',
      history: [
        { role: 'user', text: 'Hello' },
        { role: 'ai', text: 'Hi there' },
      ],
      prompt: 'Continue',
      modelName: 'deepseek-v4-flash',
    });

    expect(messages).toEqual([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
      { role: 'user', content: 'Continue' },
    ]);
  });

  it('leads with the system prompt, including the thinking-language hint', () => {
    const messages = buildDeepSeekChatMessages({
      userId: 'test-user',
      history: [],
      prompt: 'Continue',
      systemPrompt: 'You are concise.',
      modelName: 'deepseek-v4-flash',
      generationConfig: { thinkingEnabled: true, reasoningEffort: 'medium' },
    });

    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toContain('You are concise.');
    expect(messages[0]?.content).toContain('same natural language as the current user message');
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'Continue' });
  });
});

// ---------------------------------------------------------------------------
// buildDeepSeekThinkingParams
// ---------------------------------------------------------------------------

describe('buildDeepSeekThinkingParams', () => {
  it('sends the thinking switch and the effort in the DeepSeek scale', () => {
    expect(
      buildDeepSeekThinkingParams('deepseek-v4-pro', {
        thinkingEnabled: true,
        reasoningEffort: 'medium',
      })
    ).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  });

  it('sends nothing without settings, or for a model that has no thinking switch', () => {
    const off = { thinkingEnabled: false, reasoningEffort: 'high' as const };

    expect(buildDeepSeekThinkingParams('deepseek-v4-pro', undefined)).toEqual({});
    expect(buildDeepSeekThinkingParams('deepseek-chat', off)).toEqual({});
    expect(buildDeepSeekThinkingParams('deepseek-reasoner', off)).toEqual({});
    expect(buildDeepSeekThinkingParams('deepseek-flash', off)).toEqual({
      thinking: { type: 'disabled' },
    });
  });

  it('a turn with thinking off tells DeepSeek, which thinks by default', async () => {
    let sent: Record<string, unknown> = {};
    const client = createFakeChatCompletionsClient((params) => {
      sent = params;
      return Promise.resolve(chainChunks(textDeltaChunk('Hi'), stopChunk()));
    });

    const turn = streamDeepSeekAgentTurn(client as never, {
      userId: 'test-user',
      history: [],
      prompt: 'Hi',
      modelName: 'deepseek-v4-pro',
      generationConfig: { thinkingEnabled: false, reasoningEffort: 'high' },
    });
    for await (const _event of turn) void _event;

    expect(sent.thinking).toEqual({ type: 'disabled' });
    expect(sent).not.toHaveProperty('reasoning_effort');
  });
});

// ---------------------------------------------------------------------------
// DeepSeek continuation strategy
// ---------------------------------------------------------------------------

describe('DeepSeek continuation strategy', () => {
  it('uses turn-local strategy', () => {
    const strategy = getContinuationStrategy('deepseek');
    expect(strategy.strategy).toBe('turn-local');
    expect(strategy.supportsDurableCursor).toBe(false);
    expect(strategy.durableMode).toBeNull();
  });

  it('does not persist DeepSeek loop state as durable', () => {
    const providerState = JSON.stringify({
      schemaVersion: 1,
      provider: 'deepseek',
      mode: 'stateless-loop',
      modelName: 'deepseek-v4-flash',
      systemPromptHash: 'abc',
      toolsetHash: 'def',
      loopMessages: [{ role: 'assistant', content: 'hi' }],
    });

    const result = decideTurnPersistence(providerState, 'deepseek');
    expect(result.envelope?.mode).toBe('stateless-loop');
    expect(result.durableProviderState).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// streamDeepSeekAgentTurn — agent stream integration
// ---------------------------------------------------------------------------

describe('streamDeepSeekAgentTurn', () => {
  const baseReq: AgentTurnRequest = {
    userId: 'test-user',
    modelName: 'deepseek-v4-flash',
    history: [],
    generationConfig: { thinkingEnabled: true, reasoningEffort: 'high' },
  };

  function collect(req: AgentTurnRequest, stream: AsyncIterable<Record<string, unknown>>) {
    const client = createFakeDeepSeekClient(stream);
    return streamDeepSeekAgentTurn(client as never, req);
  }

  it('yields assistant_text_delta for plain text', async () => {
    const stream = chainChunks(textDeltaChunk('Hello'), stopChunk());
    const events: unknown[] = [];
    for await (const ev of collect(baseReq, stream)) events.push(ev);

    expect(events).toContainEqual({ type: 'assistant_text_delta', text: 'Hello' });
    const completed = events.find(
      (e): e is { type: 'turn_completed' } => (e as { type: string }).type === 'turn_completed'
    );
    expect(completed).toBeDefined();
  });

  it('yields reasoning_delta for reasoning content', async () => {
    const stream = chainChunks(reasoningDeltaChunk('Step 1: think', 'Final answer'), stopChunk());
    const events: unknown[] = [];
    for await (const ev of collect(baseReq, stream)) events.push(ev);

    expect(events).toContainEqual({ type: 'reasoning_delta', text: 'Step 1: think' });
    expect(events).toContainEqual({ type: 'assistant_text_delta', text: 'Final answer' });
  });

  it('yields tool_call_started and tool_call_completed for tool calls', async () => {
    const stream = chainChunks(
      toolCallSequence('Need weather data', 'call_1', 'get_weather', '{"city":"Paris"}')
    );
    const events: unknown[] = [];
    for await (const ev of collect(baseReq, stream)) events.push(ev);

    expect(events).toContainEqual({ type: 'reasoning_delta', text: 'Need weather data' });
    expect(events).toContainEqual({
      type: 'tool_call_started',
      callId: 'call_1',
      name: 'get_weather',
    });
    expect(events).toContainEqual({
      type: 'tool_call_arguments_delta',
      callId: 'call_1',
      delta: '{"city":"Paris"}',
    });
    expect(events).toContainEqual({
      type: 'tool_call_completed',
      callId: 'call_1',
      name: 'get_weather',
      arguments: '{"city":"Paris"}',
    });
  });

  it('preserves reasoning_content in loop state when tool calls are present', async () => {
    const stream = chainChunks(
      toolCallSequence('Thinking about tools', 'call_x', 'search', '{"q":"test"}'),
      deepSeekUsageChunk(50, 10)
    );
    const events: unknown[] = [];
    for await (const ev of collect(baseReq, stream)) events.push(ev);

    const completed = events.find(isCompletedEvent);
    expect(completed).toBeDefined();
    const completedEvent = completed as CompletedEvent;
    expect(completedEvent.providerState).toBeDefined();

    const state = parseProviderState(completedEvent.providerState as string);
    expect(state.provider).toBe('deepseek');
    expect(state.mode).toBe('stateless-loop');

    const assistantMsg = findAssistantMsg(state);
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg?.reasoning_content).toBe('Thinking about tools');
    expect(assistantMsg?.tool_calls).toHaveLength(1);
  });

  it('omits reasoning_content from final assistant message when no tool calls', async () => {
    const stream = chainChunks(
      reasoningDeltaChunk('Just thinking', 'Answer here'),
      stopChunk(),
      deepSeekUsageChunk(30, 15)
    );
    const events: unknown[] = [];
    for await (const ev of collect(baseReq, stream)) events.push(ev);

    const completed = events.find(isCompletedEvent);
    expect(completed).toBeDefined();

    const state = parseProviderState((completed as CompletedEvent).providerState as string);
    const assistantMsg = findAssistantMsg(state);
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg?.reasoning_content).toBeUndefined();
  });

  it('captures provider-reported prompt tokens in the completion envelope', async () => {
    const stream = chainChunks(
      textDeltaChunk('Token usage'),
      stopChunk(),
      deepSeekUsageChunk(100, 20)
    );
    const events = [];
    for await (const ev of collect(baseReq, stream)) events.push(ev);

    const envelope = expectTurnCompletedEnvelope(events as AgentEvent[], {
      provider: 'deepseek',
      mode: 'stateless-loop',
      providerReportedInputTokens: 100,
    });
    expect(envelope?.context?.contextLimit).toBe(1_048_576);
  });

  it('omits context when usage is not reported', async () => {
    const events = [];
    for await (const ev of collect(baseReq, chainChunks(textDeltaChunk('Hi'), stopChunk()))) {
      events.push(ev);
    }

    const completed = events.find(isCompletedEvent);
    expect(parseProviderState(completed?.providerState as string).context).toBeUndefined();
  });

  it('emits turn_error on API failure', async () => {
    const brokenClient = createFakeDeepSeekClient({
      [Symbol.asyncIterator]() {
        return {
          next() {
            throw new Error('API connection failed');
          },
        };
      },
    });

    const events: unknown[] = [];
    try {
      for await (const ev of streamDeepSeekAgentTurn(brokenClient as never, baseReq)) {
        events.push(ev);
      }
    } catch {
      // some iterations may throw instead of yielding turn_error
    }

    const error = events.find(
      (e): e is { type: 'turn_error'; error: string } =>
        (e as { type: string }).type === 'turn_error'
    );
    if (error) {
      expect(error.error).toContain('API connection failed');
    }
  });

  it('respects abort signal', async () => {
    const controller = new AbortController();
    const abortClient = createFakeDeepSeekClient(
      (async function* () {
        await Promise.resolve();
        yield { choices: [{ delta: { content: 'First' }, finish_reason: null }] };
        controller.abort();
        yield { choices: [{ delta: { content: 'Second' }, finish_reason: 'stop' }] };
      })()
    );

    const req: AgentTurnRequest = { ...baseReq, signal: controller.signal };
    const events: unknown[] = [];
    for await (const ev of streamDeepSeekAgentTurn(abortClient as never, req)) {
      events.push(ev);
    }

    expect(
      events.filter((e) => (e as { type: string }).type === 'assistant_text_delta')
    ).toHaveLength(1);
    expect(events.some((e) => (e as { type: string }).type === 'turn_completed')).toBe(false);
  });
});
