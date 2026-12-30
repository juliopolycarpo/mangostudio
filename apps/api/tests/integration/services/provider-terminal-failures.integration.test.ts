import { describe, expect, it } from 'bun:test';

import OpenAI from 'openai';

import { CHATGPT_RESPONSES_POLICY } from '../../../src/services/providers/chatgpt';
import {
  streamAgentTurnWithResponses,
  streamResponses,
} from '../../../src/services/providers/core/responses-protocol/stream';
import { streamDeepSeekAgentTurn } from '../../../src/services/providers/deepseek/agent-stream';
import { streamDeepSeekText } from '../../../src/services/providers/deepseek/text-stream';
import { streamOAICompatAgentTurn } from '../../../src/services/providers/openai-compatible/chat-completions-stream';
import {
  generateChatCompletionText,
  streamChatCompletionText,
} from '../../../src/services/providers/openai/chat-completions';
import {
  streamAgentTurnWithResponsesAPI,
  streamWithResponsesAPI,
} from '../../../src/services/providers/openai/responses-stream';
import type {
  AgentEvent,
  AgentTurnRequest,
  StreamingChunk,
} from '../../../src/services/providers/types';
import { collectAgentEvents } from '../../support/providers/agent-event-collector';

const REQUEST = {
  userId: 'fixture-user',
  modelName: 'gpt-4o',
  prompt: 'Hello',
  history: [],
} satisfies AgentTurnRequest;

function createWireFixture(body: string, contentType: string) {
  const requests: string[] = [];
  function respondWithBody(request: Request | URL | string): Promise<Response> {
    requests.push(request instanceof Request ? request.url : String(request));
    return Promise.resolve(new Response(body, { headers: { 'content-type': contentType } }));
  }
  return {
    client: new OpenAI({
      apiKey: 'fixture-key',
      baseURL: 'https://provider-fixture.invalid/v1',
      maxRetries: 0,
      fetch: respondWithBody,
    }),
    requests,
  };
}

function createSseFixture(events: readonly unknown[]) {
  const body = [...events.map((event) => `data: ${JSON.stringify(event)}\n\n`), 'data: [DONE]\n\n'];
  return createWireFixture(body.join(''), 'text/event-stream');
}

async function collectText(
  stream: AsyncIterable<StreamingChunk>,
  chunks: StreamingChunk[]
): Promise<void> {
  for await (const chunk of stream) chunks.push(chunk);
}

const RESPONSE_FAILURES = [
  {
    event: {
      type: 'response.failed',
      response: { status: 'failed', error: { code: 'server_error', message: 'Model unavailable' } },
    },
    message: 'server_error: Model unavailable',
  },
  {
    event: { type: 'error', code: 'rate_limit_exceeded', message: 'Try again later' },
    message: 'rate_limit_exceeded: Try again later',
  },
  {
    event: { type: 'response.failed', response: { status: 'failed', error: null } },
    message: 'Responses stream failed.',
  },
];

const OUTPUT_LIMIT_MESSAGE =
  'The reply was cut short at a token limit. Ask for a shorter one, or raise the max output tokens of this provider in Settings if it has that setting.';
const CONTENT_FILTER_MESSAGE = "The reply was cut short by the provider's content filter.";

const RESPONSES_CUT_SHORT = [
  { reason: 'max_output_tokens', message: OUTPUT_LIMIT_MESSAGE },
  { reason: 'content_filter', message: CONTENT_FILTER_MESSAGE },
  { reason: 'max_messages', message: 'The reply was cut short: max_messages' },
  {
    reason: undefined,
    message:
      'The reply was cut short before it was finished. The provider gave no reason; the output token limit is a common one.',
  },
].map(({ reason, message }) => ({
  event: {
    type: 'response.incomplete',
    response: { status: 'incomplete', incomplete_details: reason ? { reason } : null },
  },
  message,
}));

describe('Responses terminal failure wire events', () => {
  it.each([...RESPONSE_FAILURES, ...RESPONSES_CUT_SHORT])(
    'fails OpenAI and ChatGPT streams on $message',
    async ({ event, message }) => {
      const { client, requests } = createSseFixture([
        { type: 'response.output_text.delta', delta: 'Partial' },
        event,
        { type: 'response.output_text.delta', delta: 'Unexpected after failure' },
        { type: 'response.completed', response: { id: 'unexpected_cursor', output: [] } },
      ]);
      const expected: AgentEvent[] = [
        { type: 'assistant_text_delta', text: 'Partial' },
        { type: 'turn_error', error: message },
      ];
      const req = {
        ...REQUEST,
        providerState: JSON.stringify({ provider: 'openai', responseId: 'prev_fixture' }),
      };
      expect(await collectAgentEvents(streamAgentTurnWithResponsesAPI(client, req))).toEqual(
        expected
      );
      expect(
        await collectAgentEvents(
          streamAgentTurnWithResponses(client, REQUEST, CHATGPT_RESPONSES_POLICY)
        )
      ).toEqual(expected);

      for (const stream of [
        streamWithResponsesAPI(client, REQUEST),
        streamResponses(client, REQUEST, CHATGPT_RESPONSES_POLICY),
      ]) {
        const chunks: StreamingChunk[] = [];
        await expect(collectText(stream, chunks)).rejects.toThrow(message);
        expect(chunks).toEqual([{ type: 'text', text: 'Partial', done: false }]);
      }
      expect(requests).toHaveLength(4);
    }
  );
});

describe('Chat Completions terminal failure wire events', () => {
  it.each(['insufficient_system_resource', 'aborted'])(
    'fails on %s without finalizing pending tools',
    async (reason) => {
      const { client } = createSseFixture([
        { choices: [{ delta: { content: 'Partial' }, finish_reason: null }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'search', arguments: '{"query":"x"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: reason }] },
        { choices: [{ delta: { content: 'Unexpected after failure' }, finish_reason: 'stop' }] },
      ]);
      const req = { ...REQUEST, modelName: 'deepseek-v4-flash' };
      const message = `Chat Completions generation failed: ${reason}`;
      for (const stream of [
        streamDeepSeekAgentTurn(client, req),
        streamOAICompatAgentTurn(client, req),
      ]) {
        expect(await collectAgentEvents(stream)).toEqual([
          { type: 'assistant_text_delta', text: 'Partial' },
          { type: 'tool_call_started', callId: 'call_1', name: 'search' },
          { type: 'tool_call_arguments_delta', callId: 'call_1', delta: '{"query":"x"}' },
          { type: 'turn_error', error: message },
        ]);
      }

      const deepSeek: StreamingChunk[] = [];
      await collectText(streamDeepSeekText(client, req), deepSeek);
      expect(deepSeek).toEqual([
        { type: 'text', text: 'Partial', done: false },
        { type: 'error', content: message, done: true },
      ]);
      const compatible: StreamingChunk[] = [];
      await expect(
        collectText(streamChatCompletionText(client, req, 'max_tokens'), compatible)
      ).rejects.toThrow(message);
      expect(compatible).toEqual([{ type: 'text', text: 'Partial', done: false }]);
    }
  );
});

describe('non-streaming Chat Completions failures', () => {
  it.each(['insufficient_system_resource', 'aborted'])(
    'fails on %s with partial content',
    async (reason) => {
      const { client } = createWireFixture(
        JSON.stringify({ choices: [{ message: { content: 'Partial' }, finish_reason: reason }] }),
        'application/json'
      );
      await expect(generateChatCompletionText(client, REQUEST, 'No text')).rejects.toThrow(
        `Chat Completions generation failed: ${reason}`
      );
    }
  );
});

describe('Chat Completions replies that were cut short', () => {
  const CUT_SHORT = [
    { reason: 'length', message: OUTPUT_LIMIT_MESSAGE },
    { reason: 'content_filter', message: CONTENT_FILTER_MESSAGE },
  ];
  const req = { ...REQUEST, modelName: 'deepseek-v4-flash' };
  const agentTurns = [streamDeepSeekAgentTurn, streamOAICompatAgentTurn];

  /** Compatible servers often put the last text and the finish reason in one chunk. */
  const replyEndingWith = (reason: string) =>
    createSseFixture([
      { choices: [{ delta: { content: 'Half an ' }, finish_reason: null }] },
      { choices: [{ delta: { content: 'answer' }, finish_reason: reason }] },
    ]).client;

  it.each(CUT_SHORT)('reports $reason after all of its text', async ({ reason, message }) => {
    const client = replyEndingWith(reason);

    for (const streamTurn of agentTurns) {
      expect(await collectAgentEvents(streamTurn(client, req))).toEqual([
        { type: 'assistant_text_delta', text: 'Half an ' },
        { type: 'assistant_text_delta', text: 'answer' },
        { type: 'turn_error', error: message },
      ]);
    }

    const text: StreamingChunk[] = [
      { type: 'text', text: 'Half an ', done: false },
      { type: 'text', text: 'answer', done: false },
    ];
    const deepSeek: StreamingChunk[] = [];
    await collectText(streamDeepSeekText(client, req), deepSeek);
    expect(deepSeek).toEqual([...text, { type: 'error', content: message, done: true }]);
    const openAI: StreamingChunk[] = [];
    await expect(
      collectText(streamChatCompletionText(client, req, 'max_tokens'), openAI)
    ).rejects.toThrow(message);
    expect(openAI).toEqual(text);
  });

  it.each(CUT_SHORT)('reports $reason on a reply that is not streamed', async (cut) => {
    const { client } = createWireFixture(
      JSON.stringify({ choices: [{ message: { content: 'Half' }, finish_reason: cut.reason }] }),
      'application/json'
    );
    await expect(generateChatCompletionText(client, REQUEST, 'No text')).rejects.toThrow(
      cut.message
    );
  });

  it('does not finish a tool call that was cut short', async () => {
    const call = { index: 0, id: 'call_1', type: 'function' };
    const { client } = createSseFixture([
      {
        choices: [
          {
            delta: { tool_calls: [{ ...call, function: { name: 'search', arguments: '{"q' } }] },
            finish_reason: 'length',
          },
        ],
      },
    ]);
    for (const streamTurn of agentTurns) {
      const types = (await collectAgentEvents(streamTurn(client, req))).map(({ type }) => type);
      expect(types).toEqual(['tool_call_started', 'tool_call_arguments_delta', 'turn_error']);
    }
  });

  it.each(['stop', 'eos', 'end_turn', 'unknown', 'toString'])(
    'accepts the finish reason %s from a compatible server',
    async (reason) => {
      const events = await collectAgentEvents(
        streamOAICompatAgentTurn(replyEndingWith(reason), req)
      );
      expect(events.at(-1)?.type).toBe('turn_completed');
    }
  );
});
