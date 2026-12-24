import { describe, expect, it } from 'bun:test';

import { streamAnthropicAgentTurn } from '../../../../src/services/providers/anthropic/stream';
import { CHATGPT_RESPONSES_POLICY } from '../../../../src/services/providers/chatgpt';
import {
  computeSystemPromptHash,
  computeToolsetHash,
} from '../../../../src/services/providers/core/continuation-envelope';
import { streamAgentTurnWithResponses } from '../../../../src/services/providers/core/responses-protocol/stream';
import { streamDeepSeekAgentTurn } from '../../../../src/services/providers/deepseek/agent-stream';
import { streamGeminiAgentTurn } from '../../../../src/services/providers/gemini/interactions-stream';
import { streamOAICompatAgentTurn } from '../../../../src/services/providers/openai-compatible/chat-completions-stream';
import { streamAgentTurnWithResponsesAPI } from '../../../../src/services/providers/openai/responses-stream';
import type { AgentEvent, AgentTurnRequest } from '../../../../src/services/providers/types';
import { collectAgentEvents } from '../../../support/providers/agent-event-collector';
import { createFakeAnthropicClient } from '../../../support/providers/fake-anthropic-messages';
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
type Capture = (sent: SentRequest) => void;

const SEARCH_TOOL = {
  name: 'search',
  description: 'Searches.',
  parameters: { type: 'object', properties: {} },
};
const PROMPT = 'Summarize now.';

function envelope(provider: string, mode: string, extra: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: 1,
    provider,
    mode,
    modelName: 'some-model',
    systemPromptHash: computeSystemPromptHash(undefined),
    toolsetHash: computeToolsetHash([SEARCH_TOOL]),
    ...extra,
  });
}

/** A Responses client that records the request and completes at once. */
function createFakeResponsesClient(capture: Capture) {
  return {
    responses: {
      create: (params: SentRequest) => {
        capture(params);
        return Promise.resolve(
          (async function* () {
            await Promise.resolve();
            yield { type: 'response.completed', response: { id: 'resp_2', output: [] } };
          })()
        );
      },
    },
  };
}

function createFakeChatClient(capture: Capture) {
  return createFakeChatCompletionsClient((params) => {
    capture(params);
    return Promise.resolve(chainChunks(stopChunk()));
  });
}

const CHAT_CALL = {
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }],
};
const CHAT_EXPECTED = {
  messages: [
    CHAT_CALL,
    { role: 'tool', tool_call_id: 'call_1', content: 'found' },
    { role: 'user', content: PROMPT },
  ],
  tools: [{ function: { name: 'search' } }],
  tool_choice: 'none',
};
const ANTHROPIC_CALL = {
  role: 'assistant',
  content: [{ type: 'tool_use', id: 'call_1', name: 'search', input: {} }],
};
const RESPONSES_CALL = {
  type: 'function_call',
  call_id: 'call_1',
  name: 'search',
  arguments: '{}',
};
const RESPONSES_ANSWER = [
  { type: 'function_call_output', call_id: 'call_1', output: 'found' },
  { role: 'user', content: PROMPT },
];

const ADAPTERS: ReadonlyArray<{
  label: string;
  providerState: string;
  stream: (req: AgentTurnRequest, capture: Capture) => AsyncIterable<AgentEvent>;
  expected: SentRequest;
}> = [
  {
    label: 'Anthropic',
    providerState: envelope('anthropic', 'stateless-loop', { loopMessages: [ANTHROPIC_CALL] }),
    stream: (req, capture) =>
      streamAnthropicAgentTurn(createFakeAnthropicClient(capture) as never, req),
    expected: {
      messages: [
        ANTHROPIC_CALL,
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'found', is_error: false },
            { type: 'text', text: PROMPT },
          ],
        },
      ],
      tools: [{ name: 'search' }],
      tool_choice: { type: 'none' },
    },
  },
  {
    label: 'DeepSeek',
    providerState: envelope('deepseek', 'stateless-loop', { loopMessages: [CHAT_CALL] }),
    stream: (req, capture) => streamDeepSeekAgentTurn(createFakeChatClient(capture) as never, req),
    expected: CHAT_EXPECTED,
  },
  {
    label: 'openai-compatible',
    providerState: envelope('openai-compatible', 'stateless-loop', { loopMessages: [CHAT_CALL] }),
    stream: (req, capture) => streamOAICompatAgentTurn(createFakeChatClient(capture) as never, req),
    expected: CHAT_EXPECTED,
  },
  {
    label: 'OpenAI',
    providerState: envelope('openai', 'responses', { cursor: 'resp_1' }),
    stream: (req, capture) =>
      streamAgentTurnWithResponsesAPI(createFakeResponsesClient(capture) as never, req),
    expected: {
      previous_response_id: 'resp_1',
      input: RESPONSES_ANSWER,
      tools: [{ name: 'search' }],
      tool_choice: 'none',
    },
  },
  {
    label: 'ChatGPT',
    providerState: envelope('chatgpt', 'stateless-loop', {
      sessionId: 'session-1',
      loopItems: [RESPONSES_CALL],
    }),
    stream: (req, capture) =>
      streamAgentTurnWithResponses(
        createFakeResponsesClient(capture) as never,
        req,
        CHATGPT_RESPONSES_POLICY
      ),
    expected: {
      input: [RESPONSES_CALL, ...RESPONSES_ANSWER],
      tools: [{ name: 'search' }],
      tool_choice: 'none',
    },
  },
  {
    label: 'Gemini',
    providerState: envelope('gemini', 'interactions', { cursor: 'int_1' }),
    stream: (req, capture) =>
      streamGeminiAgentTurn(
        req,
        createFakeGeminiInteractionsClient((params) => {
          capture(params);
          return Promise.resolve(completedInteractionEvent());
        }) as never
      ),
    expected: {
      previous_interaction_id: 'int_1',
      input: [
        { type: 'function_result', call_id: 'call_1', name: 'search', result: 'found' },
        { type: 'user_input', content: [{ type: 'text', text: PROMPT }] },
      ],
      tools: [{ name: 'search' }],
      generation_config: { tool_choice: 'none' },
    },
  },
];

describe('a prompt that follows the last tool results', () => {
  it.each(ADAPTERS)(
    'goes to $label after the results, with the tools and no choice to call them',
    async ({ stream, providerState, expected }) => {
      const requests: SentRequest[] = [];

      await collectAgentEvents(
        stream(
          {
            userId: 'u1',
            modelName: 'some-model',
            history: [],
            prompt: PROMPT,
            toolResults: [{ callId: 'call_1', name: 'search', result: 'found' }],
            toolDefinitions: [SEARCH_TOOL],
            toolChoice: 'none',
            providerState,
            generationConfig: { thinkingEnabled: false, reasoningEffort: 'medium' },
          },
          (sent) => requests.push(sent)
        )
      );

      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject(expected);
    }
  );
});
