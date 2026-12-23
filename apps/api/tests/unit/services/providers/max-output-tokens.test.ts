import { describe, expect, it } from 'bun:test';

import { streamAnthropicAgentTurn } from '../../../../src/services/providers/anthropic/stream';
import { streamDeepSeekAgentTurn } from '../../../../src/services/providers/deepseek/agent-stream';
import {
  generateDeepSeekText,
  streamDeepSeekText,
} from '../../../../src/services/providers/deepseek/text-stream';
import { streamGeminiAgentTurn } from '../../../../src/services/providers/gemini/interactions-stream';
import { generateGeminiTextStream } from '../../../../src/services/providers/gemini/text';
import { streamOAICompatAgentTurn } from '../../../../src/services/providers/openai-compatible/chat-completions-stream';
import { streamChatCompletionText } from '../../../../src/services/providers/openai/chat-completions';
import type {
  AgentEvent,
  AgentTurnRequest,
  GenerationConfig,
  StreamingChunk,
  TextGenerationRequest,
} from '../../../../src/services/providers/types';
import { collectAgentEvents } from '../../../support/providers/agent-event-collector';
import {
  chainChunks,
  createFakeChatCompletionsClient,
  stopChunk,
} from '../../../support/providers/fake-chat-completions';
import {
  completedInteractionEvent,
  createFakeGeminiInteractionsClient,
} from '../../../support/providers/fake-gemini-interactions';

type SentRequest = Record<string, unknown>;
type StreamTurn = (
  req: AgentTurnRequest,
  capture: (sent: SentRequest) => void
) => AsyncIterable<AgentEvent>;

/** An Anthropic-shaped client that records the request and ends the reply at once. */
function createFakeAnthropicClient(capture: (sent: SentRequest) => void) {
  return {
    messages: {
      stream: (params: SentRequest) => {
        capture(params);
        return {
          [Symbol.asyncIterator]: async function* () {
            await Promise.resolve();
            yield { type: 'message_stop' };
          },
          finalMessage: () =>
            Promise.resolve({ content: [], usage: { input_tokens: 1, output_tokens: 0 } }),
        };
      },
    },
  };
}

const streamAnthropic: StreamTurn = (req, capture) =>
  streamAnthropicAgentTurn(createFakeAnthropicClient(capture) as never, req);

const streamGemini: StreamTurn = (req, capture) =>
  streamGeminiAgentTurn(
    req,
    createFakeGeminiInteractionsClient((params) => {
      capture(params);
      return Promise.resolve(completedInteractionEvent());
    }) as never
  );

function chatCompletionsTurn(
  streamTurn: typeof streamDeepSeekAgentTurn | typeof streamOAICompatAgentTurn
): StreamTurn {
  return (req, capture) =>
    streamTurn(
      createFakeChatCompletionsClient((params) => {
        capture(params);
        return Promise.resolve(chainChunks(stopChunk()));
      }) as never,
      req
    );
}

async function sentRequest(
  streamTurn: StreamTurn,
  modelName: string,
  generationConfig: Partial<GenerationConfig>
): Promise<SentRequest> {
  let sent: SentRequest | undefined;
  await collectAgentEvents(
    streamTurn(
      {
        userId: 'u1',
        modelName,
        history: [],
        prompt: 'Hello',
        generationConfig: {
          thinkingEnabled: false,
          reasoningEffort: 'medium',
          ...generationConfig,
        },
      },
      (params) => {
        sent = params;
      }
    )
  );
  if (!sent) throw new Error(`expected a request for ${modelName} | received: none`);
  return sent;
}

describe('the max output tokens setting reaches the vendor request', () => {
  it.each([
    { label: 'DeepSeek', stream: chatCompletionsTurn(streamDeepSeekAgentTurn) },
    { label: 'openai-compatible', stream: chatCompletionsTurn(streamOAICompatAgentTurn) },
  ])('sends max_tokens to $label only when it is set', async ({ stream }) => {
    expect(await sentRequest(stream, 'chat-model', { maxOutputTokens: 32_000 })).toMatchObject({
      max_tokens: 32_000,
    });
    expect(await sentRequest(stream, 'chat-model', {})).not.toHaveProperty('max_tokens');
  });

  it('sends max_output_tokens to Gemini next to the thinking config', async () => {
    const sent = await sentRequest(streamGemini, 'gemini-3-flash-preview', {
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxOutputTokens: 32_000,
    });

    expect(sent.generation_config).toEqual({
      thinking_level: 'high',
      thinking_summaries: 'auto',
      max_output_tokens: 32_000,
    });
  });

  it('sends max_output_tokens to a Gemini model that has no thinking config', async () => {
    const capped = await sentRequest(streamGemini, 'gemini-2.0-flash', { maxOutputTokens: 900 });
    const uncapped = await sentRequest(streamGemini, 'gemini-2.0-flash', {});

    expect(capped.generation_config).toEqual({ max_output_tokens: 900 });
    expect(uncapped).not.toHaveProperty('generation_config');
  });

  it('sends max_tokens to Anthropic and keeps the default when it is not set', async () => {
    expect(
      await sentRequest(streamAnthropic, 'claude-haiku-4-5', { maxOutputTokens: 32_000 })
    ).toMatchObject({ max_tokens: 32_000 });
    expect(await sentRequest(streamAnthropic, 'claude-haiku-4-5', {})).toMatchObject({
      max_tokens: 8192,
    });
  });

  it.each([
    { maxOutputTokens: 32_000, thinking: { type: 'enabled', budget_tokens: 8192 } },
    { maxOutputTokens: 6000, thinking: { type: 'enabled', budget_tokens: 3000 } },
    // Half of this limit is under the 1024 tokens a thinking budget needs.
    { maxOutputTokens: 2000, thinking: undefined },
  ])(
    'fits the Anthropic thinking budget inside a limit of $maxOutputTokens',
    async ({ maxOutputTokens, thinking }) => {
      const sent = await sentRequest(streamAnthropic, 'claude-haiku-4-5', {
        thinkingEnabled: true,
        reasoningEffort: 'high',
        maxOutputTokens,
      });

      expect(sent.max_tokens).toBe(maxOutputTokens);
      expect(sent.thinking).toEqual(thinking);
    }
  );

  it.each(['claude-opus-4-7', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-next-9'])(
    'sends adaptive thinking and an effort level, not a budget, to %s',
    async (modelName) => {
      const sent = await sentRequest(streamAnthropic, modelName, {
        thinkingEnabled: true,
        reasoningEffort: 'high',
        maxOutputTokens: 32_000,
      });

      expect(sent).toMatchObject({
        max_tokens: 32_000,
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'high' },
      });
    }
  );
});

type StreamText = (
  req: TextGenerationRequest,
  capture: (sent: SentRequest) => void
) => AsyncIterable<StreamingChunk>;

function recordingChatCompletionsClient(capture: (sent: SentRequest) => void) {
  return createFakeChatCompletionsClient((params) => {
    capture(params);
    return Promise.resolve(chainChunks(stopChunk()));
  }) as never;
}

const streamGeminiText: StreamText = (req, capture) =>
  generateGeminiTextStream(
    {
      models: {
        generateContentStream: (params: { config: SentRequest }) => {
          capture(params.config);
          return Promise.resolve(
            (async function* () {
              await Promise.resolve();
              yield { text: 'Hi' };
            })()
          );
        },
      },
    } as never,
    req
  );

async function sentTextRequest(
  streamText: StreamText,
  maxOutputTokens?: number
): Promise<SentRequest> {
  let sent: SentRequest | undefined;
  const chunks = streamText(
    {
      userId: 'u1',
      modelName: 'text-model',
      history: [],
      prompt: 'Hello',
      generationConfig: { thinkingEnabled: false, reasoningEffort: 'medium', maxOutputTokens },
    },
    (params) => {
      sent = params;
    }
  );
  for await (const _chunk of chunks) {
    // Drained only so the request is sent.
  }
  if (!sent) throw new Error('expected a text request | received: none');
  return sent;
}

describe('the max output tokens setting reaches a plain text stream', () => {
  it.each<{ label: string; field: string; stream: StreamText }>([
    {
      label: 'OpenAI',
      field: 'max_completion_tokens',
      stream: (req, capture) =>
        streamChatCompletionText(
          recordingChatCompletionsClient(capture),
          req,
          'max_completion_tokens'
        ),
    },
    {
      label: 'openai-compatible',
      field: 'max_tokens',
      stream: (req, capture) =>
        streamChatCompletionText(recordingChatCompletionsClient(capture), req, 'max_tokens'),
    },
    {
      label: 'DeepSeek',
      field: 'max_tokens',
      stream: (req, capture) => streamDeepSeekText(recordingChatCompletionsClient(capture), req),
    },
    { label: 'Gemini', field: 'maxOutputTokens', stream: streamGeminiText },
  ])('sends $field to $label only when it is set', async ({ field, stream }) => {
    expect(await sentTextRequest(stream, 900)).toMatchObject({ [field]: 900 });
    expect(await sentTextRequest(stream)).not.toHaveProperty(field);
  });

  it('leaves the limit out of a DeepSeek generateText call, which streams underneath', async () => {
    let sent: SentRequest | undefined;
    await generateDeepSeekText(
      recordingChatCompletionsClient((params) => {
        sent = params;
      }),
      {
        userId: 'u1',
        modelName: 'deepseek-v4-flash',
        history: [],
        prompt: 'Name this chat',
        generationConfig: { thinkingEnabled: false, reasoningEffort: 'low', maxOutputTokens: 32 },
      }
    );

    expect(sent).toMatchObject({ model: 'deepseek-v4-flash' });
    expect(sent).not.toHaveProperty('max_tokens');
  });
});
