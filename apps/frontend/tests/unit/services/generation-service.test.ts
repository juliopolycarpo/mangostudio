/**
 * Unit tests for the generation service: the streaming calls a turn is read
 * through and the recovery actions of an interrupted one.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { RespondStreamBody } from '@mangostudio/shared/generation';
import { en } from '@mangostudio/shared/i18n';
import type { StreamChunk } from '@mangostudio/shared/streaming';
import { externalSessionStartedChunk, SSE_FRAME_MAX_CHARS } from '@mangostudio/shared/streaming';

import type * as ApiClient from '../../../src/lib/api-client';
import { ExternalRefusalError } from '../../../src/lib/external-refusal-error';
import { ApiError } from '../../../src/lib/utils';

// Eden Treaty's generic types are too strict for jest.fn() mocks, so the factory is cast via unknown.
// `vi.hoisted` existed because `vi.mock` is hoisted above the file's own
// statements. `mock.module` is not hoisted, so plain consts are enough.
const mockRecoveryCancelPost = jest.fn();
const mockRecoveryDismissPost = jest.fn();
const mockRecoveryMessages = jest.fn(() => ({
  recovery: {
    cancel: { post: mockRecoveryCancelPost },
    dismiss: { post: mockRecoveryDismissPost },
  },
}));
const mockRecoveryChats = jest.fn(() => ({ messages: mockRecoveryMessages }));

void mock.module('../../../src/lib/api-client', () => ({
  client: {
    api: {
      chats: mockRecoveryChats,
    },
  } as unknown as typeof ApiClient,
}));

// Below the mock, never as a static import: those are evaluated first and the
// service would bind the real API client.
const {
  cancelInterruptedTurn,
  dismissInterruptedTurn,
  respondTextStream,
  startExternalReviewStream,
} = await import('../../../src/services/generation-service');

const STREAM_PATH = '/api/respond/stream';

function makeRequest(overrides: Partial<RespondStreamBody> = {}): RespondStreamBody {
  return {
    chatId: 'chat-1',
    prompt: 'Hello there',
    toolIntent: 'auto',
    ...overrides,
  } as RespondStreamBody;
}

/** Builds an SSE Response whose body streams the given pieces in order. */
function streamingResponse(pieces: string[], init?: ResponseInit): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return new Response(body, { status: 200, ...init });
}

function collectChunks() {
  const chunks: StreamChunk[] = [];
  return { chunks, onChunk: (chunk: StreamChunk) => chunks.push(chunk) };
}

describe('turn recovery actions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('calls the message-scoped cancel and dismiss endpoints', async () => {
    mockRecoveryCancelPost.mockResolvedValue({ data: {}, error: null });
    mockRecoveryDismissPost.mockResolvedValue({ data: {}, error: null });

    await cancelInterruptedTurn('chat-1', 'message-1');
    await dismissInterruptedTurn('chat-1', 'message-1');

    expect(mockRecoveryChats).toHaveBeenCalledWith({ id: 'chat-1' });
    expect(mockRecoveryMessages).toHaveBeenCalledWith({ messageId: 'message-1' });
    expect(mockRecoveryCancelPost).toHaveBeenCalledTimes(1);
    expect(mockRecoveryDismissPost).toHaveBeenCalledTimes(1);
  });

  it('surfaces a recovery action error from the API', async () => {
    mockRecoveryCancelPost.mockResolvedValue({
      data: null,
      error: { value: { error: 'Turn already completed' } },
    });

    await expect(cancelInterruptedTurn('chat-1', 'message-1')).rejects.toThrow(
      'Turn already completed'
    );
  });
});

describe('respondTextStream', () => {
  let fetchMock: ReturnType<typeof jest.fn>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    fetchMock = jest.fn();
    // `vi.stubGlobal` / `vi.unstubAllGlobals` do not exist on Bun; the original
    // is captured and put back by hand. `bun.setup.ts` also reinstates its
    // unreachable `fetch` after every test, so a missed restore cannot leak.
    originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends a POST to the stream endpoint with the serialized request and signal', async () => {
    fetchMock.mockResolvedValue(
      streamingResponse(['data: {"type":"text","text":"hi","done":false}\n'])
    );
    const controller = new AbortController();
    const { onChunk } = collectChunks();

    await respondTextStream(makeRequest({ prompt: 'Trace me' }), onChunk, controller.signal);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain(STREAM_PATH);
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      signal: controller.signal,
    });
    expect(JSON.parse(init.body)).toMatchObject({ prompt: 'Trace me', chatId: 'chat-1' });
  });

  it('parses each SSE data event and forwards it to onChunk in order', async () => {
    fetchMock.mockResolvedValue(
      streamingResponse([
        'data: {"type":"thinking_start","done":false}\n',
        'data: {"type":"text","text":"Hello","done":false}\n',
        'data: {"type":"text","text":" world","done":false}\n',
      ])
    );
    const { chunks, onChunk } = collectChunks();

    await respondTextStream(makeRequest(), onChunk);

    expect(chunks).toEqual([
      { type: 'thinking_start', done: false },
      { type: 'text', text: 'Hello', done: false },
      { type: 'text', text: ' world', done: false },
    ]);
  });

  it('delivers the conversation reset of a re-announced external session to the reducer', async () => {
    // The hub's own chunk builder, serialized as the route sends it, read back by the service the
    // app uses, and reduced: the field survives every hop that could drop it.
    const announced = (sessionId: string, conversationReset?: 'nonresumable') =>
      `data: ${JSON.stringify(
        externalSessionStartedChunk({
          sessionId,
          targetId: 'claude',
          resumed: false,
          ...(conversationReset ? { conversationReset } : {}),
        })
      )}\n`;
    fetchMock.mockResolvedValue(
      streamingResponse([announced('hub-session-1'), announced('hub-session-2', 'nonresumable')])
    );
    const { chunks, onChunk } = collectChunks();

    await respondTextStream(makeRequest(), onChunk);

    const { createTextGenerationStreamState, reduceTextGenerationStreamChunk } =
      await import('../../../src/features/generation/text-generation-stream-reducer');
    const state = chunks.reduce(
      (current, chunk) =>
        reduceTextGenerationStreamChunk(current, chunk, { pendingSubagentName: 'Pending' }),
      createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
    );
    const turn = state.parts.find((part) => part.type === 'external_turn');
    expect(
      { sessionId: turn?.sessionId, reset: turn?.conversationReset },
      'expected the turn to name hub-session-2 with conversationReset: nonresumable'
    ).toEqual({ sessionId: 'hub-session-2', reset: 'nonresumable' });
  });

  it('buffers data events split across multiple reader reads', async () => {
    fetchMock.mockResolvedValue(
      streamingResponse(['data: {"type":"text","te', 'xt":"split","done":false}\n'])
    );
    const { chunks, onChunk } = collectChunks();

    await respondTextStream(makeRequest(), onChunk);

    expect(chunks).toEqual([{ type: 'text', text: 'split', done: false }]);
  });

  it('delivers the same chunks for any read size as for one read', async () => {
    const body =
      'data: {"type":"thinking_start","done":false}\n' +
      ': keep-alive\n\n' +
      'data: not-json\n' +
      'data: {"type":"text","text":"héllo 🥭 中文","done":false}\n' +
      'data: {"type":"done","done":true}\n' +
      'data: {"type":"text","text":"never delivered","done":false}';
    const bytes = new TextEncoder().encode(body);
    const whole = collectChunks();
    fetchMock.mockResolvedValue(streamingResponse([body]));
    await respondTextStream(makeRequest(), whole.onChunk);

    // Byte reads of every size, so a boundary also falls inside a UTF-8 sequence.
    for (const size of [1, 2, 3, 5, 16]) {
      const pieces: Uint8Array[] = [];
      for (let offset = 0; offset < bytes.byteLength; offset += size) {
        pieces.push(bytes.slice(offset, offset + size));
      }
      const split = collectChunks();
      fetchMock.mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const piece of pieces) controller.enqueue(piece);
              controller.close();
            },
          })
        )
      );
      await respondTextStream(makeRequest(), split.onChunk);

      expect({ size, chunks: split.chunks }).toEqual({ size, chunks: whole.chunks });
    }
    expect(whole.chunks.map((chunk) => chunk.type)).toEqual(['thinking_start', 'text', 'done']);
  });

  // The reader used to append each read to one string and split it again, so a
  // line spanning n reads cost O(line * n): 1 MiB in 16-byte reads took several
  // seconds. The bound separates linear from quadratic; it is no benchmark.
  it('delivers a 1 MiB event read in 16-byte pieces within 2500 ms', async () => {
    const line = `data: ${JSON.stringify({ type: 'text', text: 'a'.repeat(1024 * 1024), done: false })}\n`;
    const bytes = new TextEncoder().encode(line);
    let offset = 0;
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) controller.close();
            else controller.enqueue(bytes.slice(offset, (offset += 16)));
          },
        })
      )
    );
    const { chunks, onChunk } = collectChunks();

    const startedAt = performance.now();
    await respondTextStream(makeRequest(), onChunk);
    const elapsedMs = performance.now() - startedAt;

    expect(chunks.map((chunk) => (chunk.type === 'text' ? chunk.text.length : chunk.type))).toEqual(
      [1024 * 1024]
    );
    expect(elapsedMs).toBeLessThan(2500);
  });

  it(`rejects when one line outgrows ${SSE_FRAME_MAX_CHARS} characters`, async () => {
    fetchMock.mockResolvedValue(
      streamingResponse([`data: ${'a'.repeat(SSE_FRAME_MAX_CHARS)}`, '\n'])
    );
    const { chunks, onChunk } = collectChunks();

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toThrow(
      `SSE line of ${SSE_FRAME_MAX_CHARS + 6} characters exceeds the ${SSE_FRAME_MAX_CHARS}-character limit`
    );
    expect(chunks).toEqual([]);
  });

  it('rejects when the body ends right after a valid line and the start of an oversized one', async () => {
    // One piece holds both: `push` returns the valid line, and only the
    // end-of-stream `finish` raises the refusal, so a dropped terminal line
    // cannot read as a successful call.
    fetchMock.mockResolvedValue(
      streamingResponse([
        `data: {"type":"error","error":"boom","done":true}\ndata: ${'a'.repeat(SSE_FRAME_MAX_CHARS)}`,
      ])
    );
    const { chunks, onChunk } = collectChunks();

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toThrow(
      `SSE line of ${SSE_FRAME_MAX_CHARS + 6} characters exceeds the ${SSE_FRAME_MAX_CHARS}-character limit`
    );
    expect(chunks.map((chunk) => chunk.type)).toEqual(['error']);
  });

  it.each([
    {
      name: 'a line outgrows the limit',
      piece: `data: ${'a'.repeat(SSE_FRAME_MAX_CHARS)}\n`,
      onChunk: () => undefined,
    },
    {
      name: 'onChunk throws',
      piece: 'data: {"type":"text","text":"hi","done":false}\n',
      onChunk: () => {
        throw new Error('render failed');
      },
    },
  ])('cancels the response body when $name', async ({ piece, onChunk }) => {
    const cancelBody = jest.fn();
    fetchMock.mockResolvedValue(
      new Response(
        // Stays open after its piece, as a turn that is still running does.
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode(piece)),
          cancel: cancelBody,
        })
      )
    );

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toThrow();
    expect(cancelBody).toHaveBeenCalledTimes(1);
  });

  it('forwards error events through onChunk instead of throwing', async () => {
    fetchMock.mockResolvedValue(
      streamingResponse(['data: {"type":"error","error":"boom","done":false}\n'])
    );
    const { chunks, onChunk } = collectChunks();

    await expect(respondTextStream(makeRequest(), onChunk)).resolves.toBeUndefined();
    // `expect<unknown>` because bun-types types `toEqual` against the received
    // type, and the server is free to send an error chunk with `done: false`.
    expect<unknown>(chunks).toEqual([{ type: 'error', error: 'boom', done: false }]);
  });

  it('ignores malformed JSON and non-data lines without throwing', async () => {
    fetchMock.mockResolvedValue(
      streamingResponse([
        ': keep-alive comment\n',
        '\n',
        'data: not-json\n',
        'data: {"type":"text","text":"ok","done":false}\n',
      ])
    );
    const { chunks, onChunk } = collectChunks();

    await respondTextStream(makeRequest(), onChunk);

    expect(chunks).toEqual([{ type: 'text', text: 'ok', done: false }]);
  });

  it('propagates a consumer failure and releases the stream reader', async () => {
    const response = streamingResponse([
      'data: {"type":"text","text":"first","done":false}\n',
      'data: {"type":"done","done":true}\n',
    ]);
    fetchMock.mockResolvedValue(response);
    const failure = new Error('Reducer failed');
    const onChunk = jest.fn(() => {
      throw failure;
    });

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toBe(failure);

    expect(onChunk).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
  });

  it('throws the server-provided error message when the response is not ok', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Rate limited' }), { status: 429 })
    );
    const { onChunk } = collectChunks();

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toThrow('Rate limited');
  });

  it('throws the neutral fallback when an error response has no parseable body', async () => {
    fetchMock.mockResolvedValue(new Response('upstream exploded', { status: 500 }));
    const { onChunk } = collectChunks();

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toThrow(en.errors.unknown);
  });

  it('throws the neutral fallback when an ok response carries no body', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    const { onChunk } = collectChunks();

    await expect(respondTextStream(makeRequest(), onChunk)).rejects.toThrow(en.errors.unknown);
  });
});

describe('startExternalReviewStream', () => {
  let fetchMock: ReturnType<typeof jest.fn>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    fetchMock = jest.fn();
    // `vi.stubGlobal` / `vi.unstubAllGlobals` do not exist on Bun; the original
    // is captured and put back by hand. `bun.setup.ts` also reinstates its
    // unreachable `fetch` after every test, so a missed restore cannot leak.
    originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('propagates a review consumer failure and releases the stream reader', async () => {
    const response = streamingResponse(['data: {"type":"done","done":true}\n']);
    fetchMock.mockResolvedValue(response);
    const failure = new Error('Review reducer failed');

    await expect(
      startExternalReviewStream('chat-1', { target: { type: 'uncommittedChanges' } }, () => {
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(response.body?.locked).toBe(false);
  });

  it('rejects after a terminal setup-error chunk so the review action can toast', async () => {
    fetchMock.mockResolvedValue(
      streamingResponse([
        'data: {"type":"error","error":"This agent does not offer a review of your working tree.","done":true}\n',
      ])
    );
    const { chunks, onChunk } = collectChunks();

    await expect(
      startExternalReviewStream('chat-1', { target: { type: 'uncommittedChanges' } }, onChunk)
    ).rejects.toThrow('This agent does not offer a review of your working tree.');
    expect(chunks).toEqual([
      {
        type: 'error',
        error: 'This agent does not offer a review of your working tree.',
        done: true,
      },
    ]);
  });
});

describe('startExternalReviewStream: a review the hub refused for a state of the agent', () => {
  let fetchMock: ReturnType<typeof jest.fn>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    fetchMock = jest.fn();
    originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function rejection(chunk: Record<string, unknown>): Promise<unknown> {
    fetchMock.mockResolvedValue(
      streamingResponse([`data: ${JSON.stringify({ type: 'error', done: true, ...chunk })}\n`])
    );
    return await startExternalReviewStream(
      'chat-1',
      { target: { type: 'uncommittedChanges' } },
      () => undefined
    ).then(
      () => undefined,
      (error: unknown) => error
    );
  }

  it('keeps the reason, remedy and build on the error it throws, still an ApiError', async () => {
    const error = await rejection({
      error: 'The external agent turn could not be started.',
      unavailableReason: 'version-unsupported',
      remedy: { kind: 'update' },
      requiredVersion: '0.153.4',
    });

    expect({
      isApiError: error instanceof ApiError,
      message: (error as ApiError).message,
      reason: (error as ExternalRefusalError).unavailableReason,
      remedy: (error as ExternalRefusalError).remedy,
      version: (error as ExternalRefusalError).requiredVersion,
    }).toEqual({
      isApiError: true,
      message: 'The external agent turn could not be started.',
      reason: 'version-unsupported',
      remedy: { kind: 'update' },
      version: '0.153.4',
    });
  });

  it('keeps the code a refusal without a reason carries', async () => {
    const error = await rejection({
      error: 'The external agent turn could not be started.',
      code: 'external_agent_capacity',
    });

    expect((error as ApiError).code).toBe('external_agent_capacity');
  });

  it('throws a plain ApiError for a refusal that names no reason, as an older hub sends it', async () => {
    const error = await rejection({ error: 'This agent does not offer a review.' });

    expect({
      isRefusal: error instanceof ExternalRefusalError,
      isApiError: error instanceof ApiError,
    }).toEqual({ isRefusal: false, isApiError: true });
  });
});
