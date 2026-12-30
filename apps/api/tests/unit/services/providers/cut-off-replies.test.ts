/**
 * A reply whose HTTP response ends cleanly before the provider's closing event:
 * a proxy or gateway cut it off, and the vendor SDK reports a normal end.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

import { anthropicProvider } from '../../../../src/services/providers/anthropic';
import { streamAnthropicAgentTurn } from '../../../../src/services/providers/anthropic/stream';
import { CHATGPT_RESPONSES_POLICY } from '../../../../src/services/providers/chatgpt';
import {
  streamAgentTurnWithResponses,
  streamResponses,
} from '../../../../src/services/providers/core/responses-protocol/stream';
import { streamDeepSeekAgentTurn } from '../../../../src/services/providers/deepseek/agent-stream';
import {
  generateDeepSeekText,
  streamDeepSeekText,
} from '../../../../src/services/providers/deepseek/text-stream';
import { streamGeminiAgentTurn } from '../../../../src/services/providers/gemini/interactions-stream';
import { generateGeminiTextStream } from '../../../../src/services/providers/gemini/text';
import { streamOAICompatAgentTurn } from '../../../../src/services/providers/openai-compatible/chat-completions-stream';
import { streamChatCompletionText } from '../../../../src/services/providers/openai/chat-completions';
import {
  streamAgentTurnWithResponsesAPI,
  streamWithResponsesAPI,
} from '../../../../src/services/providers/openai/responses-stream';
import type {
  AgentEvent,
  AgentTurnRequest,
  StreamingChunk,
} from '../../../../src/services/providers/types';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { insertTestUser } from '../../../support/factories';
import { collectAgentEvents } from '../../../support/providers/agent-event-collector';
import { createFakeCutOffSseFetch } from '../../../support/providers/fake-cut-off-sse';
import {
  completedInteractionEvent,
  createdInteractionEvent,
  createFakeGeminiInteractionsClient,
  functionCallDeltaEvent,
  functionCallStartEvent,
  textDeltaEvent,
} from '../../../support/providers/fake-gemini-interactions';

const CUT_OFF = 'The reply was cut off: it ended before the provider finished it. Try again.';

type Frames = readonly Record<string, unknown>[];
type Wire = typeof fetch;

// With its `prompt`, the same request also serves the text streams.
const request = (signal?: AbortSignal): AgentTurnRequest & { prompt: string } => ({
  userId: 'u1',
  modelName: 'gpt-4o',
  prompt: 'Hello',
  history: [],
  signal,
});

const anthropicClient = (wire: Wire) =>
  new Anthropic({ apiKey: 'fixture-key', maxRetries: 0, fetch: wire });

const openAIClient = (wire: Wire) =>
  new OpenAI({
    apiKey: 'fixture-key',
    baseURL: 'https://provider-fixture.invalid/v1',
    maxRetries: 0,
    fetch: wire,
  });

const ANTHROPIC_TEXT: Frames = [
  {
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial' } },
];
const ANTHROPIC_HALF_TOOL: Frames = [
  ...ANTHROPIC_TEXT,
  { type: 'content_block_stop', index: 0 },
  {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'call_1', name: 'search', input: {} },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"q' },
  },
];

const CHAT_TEXT: Frames = [{ choices: [{ delta: { content: 'Partial' }, finish_reason: null }] }];
const CHAT_HALF_TOOL: Frames = [
  ...CHAT_TEXT,
  {
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q' } }],
        },
        finish_reason: null,
      },
    ],
  },
];

const RESPONSES_TEXT: Frames = [{ type: 'response.output_text.delta', delta: 'Partial' }];
const RESPONSES_HALF_TOOL: Frames = [
  ...RESPONSES_TEXT,
  {
    type: 'response.output_item.added',
    output_index: 1,
    item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '' },
  },
  {
    type: 'response.function_call_arguments.delta',
    output_index: 1,
    item_id: 'fc_1',
    delta: '{"q',
  },
];

interface AgentPath {
  readonly path: string;
  readonly textFrames: Frames;
  readonly halfToolFrames: Frames;
  readonly run: (wire: Wire, req: AgentTurnRequest) => AsyncIterable<AgentEvent>;
  /** What follows the partial text when the user stops the turn. */
  readonly afterAbort: readonly string[];
}

const chatPath = (
  path: string,
  streamTurn: typeof streamDeepSeekAgentTurn | typeof streamOAICompatAgentTurn
): AgentPath => ({
  path,
  textFrames: CHAT_TEXT,
  halfToolFrames: CHAT_HALF_TOOL,
  run: (wire, req) => streamTurn(openAIClient(wire), req),
  afterAbort: [],
});

const responsesPath = (
  path: string,
  run: (client: OpenAI, req: AgentTurnRequest) => AsyncIterable<AgentEvent>
): AgentPath => ({
  path,
  textFrames: RESPONSES_TEXT,
  halfToolFrames: RESPONSES_HALF_TOOL,
  run: (wire, req) => run(openAIClient(wire), req),
  // `completeOnAbort` closes the stopped turn.
  afterAbort: ['turn_completed'],
});

const AGENT_PATHS: AgentPath[] = [
  {
    path: 'Anthropic',
    textFrames: ANTHROPIC_TEXT,
    halfToolFrames: ANTHROPIC_HALF_TOOL,
    run: (wire, req) => streamAnthropicAgentTurn(anthropicClient(wire), req),
    afterAbort: ['turn_error'],
  },
  chatPath('DeepSeek', streamDeepSeekAgentTurn),
  chatPath('openai-compatible', streamOAICompatAgentTurn),
  responsesPath('OpenAI Responses', streamAgentTurnWithResponsesAPI),
  responsesPath('ChatGPT Responses', (client, req) =>
    streamAgentTurnWithResponses(client, req, CHATGPT_RESPONSES_POLICY)
  ),
];

describe.each(AGENT_PATHS)('a cut-off $path agent turn', (agent) => {
  it('keeps the partial text and ends with an error', async () => {
    const wire = createFakeCutOffSseFetch(agent.textFrames);

    expect(await collectAgentEvents(agent.run(wire, request()))).toEqual([
      { type: 'assistant_text_delta', text: 'Partial' },
      { type: 'turn_error', error: CUT_OFF },
    ]);
  });

  it('does not finish a half-received tool call', async () => {
    const wire = createFakeCutOffSseFetch(agent.halfToolFrames);

    const events = await collectAgentEvents(agent.run(wire, request()));

    expect(events.map(({ type }) => type)).toEqual([
      'assistant_text_delta',
      'tool_call_started',
      'tool_call_arguments_delta',
      'turn_error',
    ]);
    expect(events.at(-1)).toEqual({ type: 'turn_error', error: CUT_OFF });
  });

  it('still ends a turn the user stopped as before', async () => {
    const user = new AbortController();
    const wire = createFakeCutOffSseFetch(agent.textFrames, { holdOpen: true });
    const types: string[] = [];
    const errors: string[] = [];

    for await (const event of agent.run(wire, request(user.signal))) {
      types.push(event.type);
      if (event.type === 'turn_error') errors.push(event.error);
      user.abort();
    }

    expect(types).toEqual(['assistant_text_delta', ...agent.afterAbort]);
    expect(errors).not.toContain(CUT_OFF);
  });
});

const PARTIAL: StreamingChunk = { type: 'text', text: 'Partial', done: false };
const DONE: StreamingChunk = { type: 'text', text: '', done: true };

interface TextPath {
  readonly path: string;
  readonly frames: Frames;
  readonly run: (wire: Wire, signal?: AbortSignal) => AsyncIterable<StreamingChunk>;
}

const TEXT_PATHS: TextPath[] = [
  {
    path: 'openai and openai-compatible Chat Completions',
    frames: CHAT_TEXT,
    run: (wire, signal) =>
      streamChatCompletionText(openAIClient(wire), request(signal), 'max_tokens'),
  },
  {
    path: 'OpenAI Responses',
    frames: RESPONSES_TEXT,
    run: (wire, signal) => streamWithResponsesAPI(openAIClient(wire), request(signal)),
  },
  {
    path: 'ChatGPT Responses',
    frames: RESPONSES_TEXT,
    run: (wire, signal) =>
      streamResponses(openAIClient(wire), request(signal), CHATGPT_RESPONSES_POLICY),
  },
];

/** Reads `stream` into `chunks`, stopping the user's `abort` at the first one when given. */
async function readChunks(
  stream: AsyncIterable<StreamingChunk>,
  chunks: StreamingChunk[],
  abort?: AbortController
): Promise<StreamingChunk[]> {
  for await (const chunk of stream) {
    chunks.push(chunk);
    abort?.abort();
  }
  return chunks;
}

describe.each(TEXT_PATHS)('a cut-off $path text stream', ({ frames, run }) => {
  it('keeps the partial text and throws', async () => {
    const chunks: StreamingChunk[] = [];

    await expect(readChunks(run(createFakeCutOffSseFetch(frames)), chunks)).rejects.toThrow(
      CUT_OFF
    );
    expect(chunks).toEqual([PARTIAL]);
  });

  it('still ends quietly when the user stops it', async () => {
    const user = new AbortController();
    const wire = createFakeCutOffSseFetch(frames, { holdOpen: true });

    expect(await readChunks(run(wire, user.signal), [], user)).toEqual([PARTIAL, DONE]);
  });
});

describe('a cut-off DeepSeek text stream', () => {
  const run = (wire: Wire, signal?: AbortSignal, timeoutMs?: number) =>
    streamDeepSeekText(openAIClient(wire), request(signal), { timeoutMs });

  it('keeps the partial text and ends with an error chunk', async () => {
    expect(await readChunks(run(createFakeCutOffSseFetch(CHAT_TEXT)), [])).toEqual([
      PARTIAL,
      { type: 'error', content: CUT_OFF, done: true },
    ]);
  });

  it('fails the collected reply', async () => {
    const client = openAIClient(createFakeCutOffSseFetch(CHAT_TEXT));

    await expect(generateDeepSeekText(client, request())).rejects.toThrow(CUT_OFF);
  });

  it('reports the deadline, which the SDK turns into a quiet end', async () => {
    const wire = createFakeCutOffSseFetch(CHAT_TEXT, { holdOpen: true });

    expect(await readChunks(run(wire, undefined, 50), [])).toEqual([
      PARTIAL,
      { type: 'error', content: 'DeepSeek response exceeded the 50 ms deadline.', done: true },
    ]);
  });

  it('still ends quietly when the user stops it', async () => {
    const user = new AbortController();
    const wire = createFakeCutOffSseFetch(CHAT_TEXT, { holdOpen: true });

    expect(await readChunks(run(wire, user.signal), [], user)).toEqual([PARTIAL, DONE]);
  });
});

describe('a cut-off Anthropic text stream', () => {
  const KEY_ENV = 'ANTHROPIC_API_KEY_CUT_OFF';
  const realFetch = globalThis.fetch;
  let userId: string;
  let keyNumber = 0;

  beforeEach(async () => {
    userId = (await insertTestUser()).id;
    // SDK clients are cached by key and keep the fetch they were built with.
    process.env[KEY_ENV] = `sk-cut-off-${++keyNumber}`;
    await upsertSecretMetadata({
      id: `anthropic-cut-off-${userId}`,
      name: 'cut-off',
      provider: 'anthropic',
      configured: true,
      source: 'environment',
      updatedAt: 1,
      enabledModels: ['claude-opus-5-6'],
      userId,
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env[KEY_ENV];
  });

  function run(wire: Wire, signal?: AbortSignal): AsyncIterable<StreamingChunk> {
    globalThis.fetch = wire;
    const stream = anthropicProvider.generateTextStream?.({
      ...request(signal),
      userId,
      modelName: 'claude-opus-5-6',
    });
    if (!stream) throw new Error('(anthropic): expected generateTextStream | received: none');
    return stream;
  }

  it('keeps the partial text and throws', async () => {
    const chunks: StreamingChunk[] = [];

    await expect(readChunks(run(createFakeCutOffSseFetch(ANTHROPIC_TEXT)), chunks)).rejects.toThrow(
      CUT_OFF
    );
    expect(chunks).toEqual([PARTIAL]);
  });

  it('still ends a stream the user stopped as before', async () => {
    const user = new AbortController();
    const wire = createFakeCutOffSseFetch(ANTHROPIC_TEXT, { holdOpen: true });
    const chunks: StreamingChunk[] = [];

    // The SDK reports the abort as its own error; that is what callers ignore.
    await expect(readChunks(run(wire, user.signal), chunks, user)).rejects.toThrow(
      'Request was aborted.'
    );
    expect(chunks).toEqual([PARTIAL]);
  });
});

describe('a cut-off Gemini text stream', () => {
  /** A client whose reply stops after one chunk that names no `finishReason`. */
  function cutOffClient(afterText: () => Promise<void> = () => Promise.resolve()) {
    return {
      models: {
        generateContentStream: () =>
          Promise.resolve(
            (async function* () {
              yield { candidates: [{ content: { parts: [{ text: 'Partial' }] } }] };
              await afterText();
            })()
          ),
      },
    } as never;
  }

  it('keeps the partial text and throws', async () => {
    const chunks: StreamingChunk[] = [];

    await expect(
      readChunks(generateGeminiTextStream(cutOffClient(), request()), chunks)
    ).rejects.toThrow(CUT_OFF);
    expect(chunks).toEqual([PARTIAL]);
  });

  it('still ends quietly when the user stops it', async () => {
    const user = new AbortController();
    const client = cutOffClient(() => {
      user.abort();
      return Promise.resolve();
    });

    expect(await readChunks(generateGeminiTextStream(client, request(user.signal)), [])).toEqual([
      PARTIAL,
      DONE,
    ]);
  });
});

describe('a cut-off Gemini interaction', () => {
  async function* reply(...steps: ReturnType<typeof textDeltaEvent>[]) {
    yield* createdInteractionEvent('int_cut');
    yield* textDeltaEvent('Partial');
    for (const step of steps) yield* step;
  }

  const run = (events: ReturnType<typeof textDeltaEvent>, signal?: AbortSignal) =>
    streamGeminiAgentTurn(
      { ...request(signal), modelName: 'gemini-2.0-flash' },
      createFakeGeminiInteractionsClient(() => Promise.resolve(events)) as never
    );

  it('keeps the partial text and ends with an error', async () => {
    expect(await collectAgentEvents(run(reply()))).toEqual([
      { type: 'assistant_text_delta', text: 'Partial' },
      { type: 'turn_error', error: CUT_OFF },
    ]);
  });

  // The SDK continues such an interaction in another request, in the same stream.
  const firstHop = () => reply(completedInteractionEvent('int_cut', 12, 'requires_continuation'));

  it('fails a reply cut off between the hops of a continued interaction', async () => {
    expect(await collectAgentEvents(run(firstHop()))).toEqual([
      { type: 'assistant_text_delta', text: 'Partial' },
      { type: 'turn_error', error: CUT_OFF },
    ]);
  });

  it('finishes a continued interaction whose last hop completed', async () => {
    async function* bothHops() {
      yield* firstHop();
      yield* createdInteractionEvent('int_cut');
      yield* textDeltaEvent(' reply');
      yield* completedInteractionEvent('int_cut');
    }

    const events = await collectAgentEvents(run(bothHops()));
    expect(events.map(({ type }) => type)).toEqual([
      'assistant_text_delta',
      'assistant_text_delta',
      'turn_completed',
    ]);
  });

  it('does not finish a half-received tool call', async () => {
    const events = await collectAgentEvents(
      run(reply(functionCallStartEvent(1, 'call_1', 'search'), functionCallDeltaEvent(1, '{"q')))
    );

    expect(events.map(({ type }) => type)).toEqual([
      'assistant_text_delta',
      'tool_call_started',
      'tool_call_arguments_delta',
      'turn_error',
    ]);
    expect(events.at(-1)).toEqual({ type: 'turn_error', error: CUT_OFF });
  });

  it('still ends a turn the user stopped as before', async () => {
    const user = new AbortController();
    const types: string[] = [];

    for await (const event of run(reply(), user.signal)) {
      types.push(event.type);
      user.abort();
    }

    expect(types).toEqual(['assistant_text_delta', 'turn_completed']);
  });
});
