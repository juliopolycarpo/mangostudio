import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { anthropicProvider } from '../../../../src/services/providers/anthropic';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { insertTestUser } from '../../../support/factories';
import { collectAgentEvents } from '../../../support/providers/agent-event-collector';

const KEY_ENV = 'ANTHROPIC_API_KEY_STOP_REASON';

interface VendorReply {
  readonly text: string;
  readonly stop_reason: string;
  readonly stop_details?: Record<string, unknown>;
}

/** Named fake for the Messages endpoint: one reply, streamed or whole as the request asks. */
function createFakeMessagesFetch({ text, ...stop }: VendorReply): typeof fetch {
  const message = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-6',
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 1 },
  };
  const content = text ? [{ type: 'text', text }] : [];
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    ...content.flatMap((block) => [
      { type: 'content_block_start', index: 0, content_block: { ...block, text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
    ]),
    { type: 'message_delta', delta: { stop_sequence: null, ...stop }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];

  return ((_input: string | URL | Request, init?: RequestInit) => {
    const { stream } = JSON.parse(init?.body as string) as { stream?: boolean };
    return Promise.resolve(
      stream
        ? new Response(
            events
              .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              .join(''),
            { headers: { 'content-type': 'text/event-stream' } }
          )
        : Response.json({ ...message, content, ...stop })
    );
  }) as typeof fetch;
}

describe('an Anthropic reply that did not end normally', () => {
  const realFetch = globalThis.fetch;
  let request: { userId: string; modelName: string; history: []; prompt: string };
  let keyNumber = 0;

  beforeEach(async () => {
    const { id: userId } = await insertTestUser();
    // SDK clients are cached by key and keep the fetch they were built with.
    process.env[KEY_ENV] = `sk-stop-reason-${++keyNumber}`;
    await upsertSecretMetadata({
      id: `anthropic-stop-reason-${userId}`,
      name: 'stop-reason',
      provider: 'anthropic',
      configured: true,
      source: 'environment',
      updatedAt: 1,
      enabledModels: ['claude-opus-5-6'],
      userId,
    });
    request = { userId, modelName: 'claude-opus-5-6', history: [], prompt: 'Hello' };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env[KEY_ENV];
  });

  const runAgentTurn = () => {
    const turn = anthropicProvider.generateAgentTurnStream?.(request);
    if (!turn) throw new Error('(anthropic): expected generateAgentTurnStream | received: none');
    return collectAgentEvents(turn);
  };

  const readTextStream = async () => {
    let text = '';
    for await (const chunk of anthropicProvider.generateTextStream?.(request) ?? []) {
      text += chunk.text ?? '';
    }
    return text;
  };

  it.each([
    {
      name: 'a refusal without details',
      reply: { text: '', stop_reason: 'refusal' },
      error: 'Claude declined to answer this request.',
    },
    {
      name: 'a refusal with details',
      reply: {
        text: '',
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cyber', explanation: 'Blocked by policy.' },
      },
      error: 'Claude declined to answer this request (cyber). Blocked by policy.',
    },
    {
      name: 'the output limit',
      reply: { text: 'Half an ans', stop_reason: 'max_tokens' },
      error:
        'The reply was cut short at a token limit. Ask for a shorter one, or raise the max output tokens of this provider in Settings if it has that setting.',
    },
    {
      name: 'a full context window',
      reply: { text: 'Half an ans', stop_reason: 'model_context_window_exceeded' },
      error:
        "The reply was cut short because the conversation filled the model's context window. Compact the chat or start a new one.",
    },
    {
      name: 'a reason this version does not know',
      reply: { text: 'Half an ans', stop_reason: 'server_timeout' },
      error: 'Generation stopped: server_timeout',
    },
  ])('reports $name on every path', async ({ reply, error }) => {
    globalThis.fetch = createFakeMessagesFetch(reply);

    const events = await runAgentTurn();

    expect(events.at(-1)).toEqual({ type: 'turn_error', error });
    expect(events.map((event) => event.type)).not.toContain('turn_completed');
    // The text that did arrive still reaches the transcript.
    expect(events.filter((event) => event.type === 'assistant_text_delta')).toEqual(
      reply.text ? [{ type: 'assistant_text_delta', text: reply.text }] : []
    );
    await expect(readTextStream()).rejects.toThrow(error);
    await expect(anthropicProvider.generateText(request)).rejects.toThrow(error);
  });

  it.each(['end_turn', 'stop_sequence', 'tool_use'])('accepts %s as a normal end', async (stop) => {
    globalThis.fetch = createFakeMessagesFetch({ text: 'An answer', stop_reason: stop });

    expect((await runAgentTurn()).at(-1)?.type).toBe('turn_completed');
    expect(await readTextStream()).toBe('An answer');
    expect(await anthropicProvider.generateText(request)).toEqual({ text: 'An answer' });
  });
});
