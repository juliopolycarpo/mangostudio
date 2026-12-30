import { afterEach, describe, expect, it } from 'bun:test';

import { generateGeminiTextStream } from '../../../../src/services/providers/gemini/text';
import type {
  StreamingChunk,
  TextGenerationRequest,
} from '../../../../src/services/providers/types';
import { moduleMockerFor } from '../../../support/mocks/module-mocks';

const mockModule = moduleMockerFor(import.meta.dir);

/**
 * Unit tests for the Gemini text stream and the provider method over it.
 * Fakes the client to verify chunk yielding without real API calls.
 */

// Chunks the mock stream will yield
const MOCK_CHUNKS = [
  { text: 'Hello', candidates: undefined, promptFeedback: undefined },
  { text: ' world', candidates: undefined, promptFeedback: undefined },
  { text: '!', candidates: [{ finishReason: 'STOP' }], promptFeedback: undefined },
];

async function* mockStream() {
  await Promise.resolve();
  for (const chunk of MOCK_CHUNKS) {
    yield chunk;
  }
}

type GeminiTextClient = Parameters<typeof generateGeminiTextStream>[0];

/** A Gemini-shaped client whose `generateContentStream` is `generate`. */
function createFakeGeminiTextClient(
  generate: (params: { config?: Record<string, unknown> }) => AsyncIterable<unknown>
): GeminiTextClient {
  return {
    models: {
      generateContentStream: (params: { config?: Record<string, unknown> }) =>
        Promise.resolve(generate(params)),
    },
  } as unknown as GeminiTextClient;
}

async function* yieldChunks(...chunks: unknown[]): AsyncIterable<unknown> {
  await Promise.resolve();
  yield* chunks;
}

const BASE_REQUEST: TextGenerationRequest = {
  userId: 'user-1',
  history: [],
  prompt: 'Hi',
  modelName: 'gemini-2.0-flash',
};

async function collectChunks(stream: AsyncIterable<StreamingChunk>): Promise<StreamingChunk[]> {
  const chunks: StreamingChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function mockGeminiSecretModule() {
  return {
    GeminiApiKeyMissingError: class GeminiApiKeyMissingError extends Error {},
    getResolvedGeminiApiKey: () => Promise.resolve('mock-api-key'),
    syncGeminiConfigFileConnectors: () => Promise.resolve(),
    validateGeminiApiKey: () => Promise.resolve(),
  };
}

describe('generateGeminiTextStream', () => {
  it('yields text chunks and a final done:true sentinel', async () => {
    const chunks = await collectChunks(
      generateGeminiTextStream(
        createFakeGeminiTextClient(() => mockStream()),
        BASE_REQUEST
      )
    );

    // Should receive one chunk per non-empty text, plus final done sentinel
    const textChunks = chunks.filter((c) => !c.done);
    const doneChunk = chunks.find((c) => c.done);

    expect(textChunks.length).toBe(3);
    expect(textChunks.map((c) => c.text).join('')).toBe('Hello world!');
    expect(doneChunk).toEqual({ type: 'text', text: '', done: true });
  });

  it('throws when prompt is blocked', async () => {
    const client = createFakeGeminiTextClient(() =>
      yieldChunks({ text: '', promptFeedback: { blockReason: 'SAFETY' }, candidates: undefined })
    );

    await expect(
      collectChunks(generateGeminiTextStream(client, { ...BASE_REQUEST, prompt: 'bad prompt' }))
    ).rejects.toThrow('Prompt blocked: SAFETY');
  });

  it('throws when the reply stops for another reason than STOP', async () => {
    const client = createFakeGeminiTextClient(() =>
      yieldChunks({ candidates: [{ finishReason: 'RECITATION' }] })
    );

    await expect(collectChunks(generateGeminiTextStream(client, BASE_REQUEST))).rejects.toThrow(
      'Generation stopped: RECITATION'
    );
  });

  it('sends the text that arrives together with the reason the reply was cut short', async () => {
    const client = createFakeGeminiTextClient(() =>
      yieldChunks({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'the end' }] } }],
      })
    );
    const received: string[] = [];
    const readAll = async () => {
      for await (const chunk of generateGeminiTextStream(client, BASE_REQUEST)) {
        received.push(chunk.text ?? '');
      }
    };

    await expect(readAll()).rejects.toThrow('The reply was cut short at a token limit.');
    expect(received).toEqual(['the end']);
  });

  it('throws when no modelName is provided', async () => {
    const client = createFakeGeminiTextClient(() => mockStream());

    await expect(
      collectChunks(generateGeminiTextStream(client, { ...BASE_REQUEST, modelName: '' }))
    ).rejects.toThrow('No Gemini text model was provided.');
  });

  it('emits thinking chunks when thinkingEnabled is true', async () => {
    const client = createFakeGeminiTextClient(() =>
      yieldChunks({
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: 'Let me think...' }, { text: 'Here is my answer.' }],
            },
            finishReason: 'STOP',
          },
        ],
      })
    );

    const chunks = await collectChunks(
      generateGeminiTextStream(client, {
        ...BASE_REQUEST,
        modelName: 'gemini-2.0-flash-thinking-exp',
        generationConfig: { thinkingEnabled: true, reasoningEffort: 'medium' },
      })
    );

    expect(chunks[0]).toEqual({ type: 'thinking', text: 'Let me think...', done: false });
    expect(chunks[1]).toEqual({ type: 'text', text: 'Here is my answer.', done: false });
    expect(chunks[2]).toEqual({ type: 'text', text: '', done: true });
  });

  it('does not add thinkingConfig when thinkingEnabled is false', async () => {
    let capturedConfig: Record<string, unknown> | undefined;
    const client = createFakeGeminiTextClient((params) => {
      capturedConfig = params.config;
      return yieldChunks({
        candidates: [{ content: { parts: [{ text: 'text' }] }, finishReason: 'STOP' }],
      });
    });

    await collectChunks(
      generateGeminiTextStream(client, {
        ...BASE_REQUEST,
        generationConfig: { thinkingEnabled: false, reasoningEffort: 'medium' },
      })
    );

    // Gemini 2.0 is a legacy model — no thinking support, config stays absent
    expect(capturedConfig).toBeDefined();
    expect(capturedConfig?.thinkingConfig).toBeUndefined();
  });

  it('falls back to chunk.text when candidate has no parts', async () => {
    const client = createFakeGeminiTextClient(() =>
      yieldChunks({ text: 'Fallback text', candidates: [{ finishReason: 'STOP' }] })
    );

    const chunks = await collectChunks(
      generateGeminiTextStream(client, {
        ...BASE_REQUEST,
        generationConfig: { thinkingEnabled: true, reasoningEffort: 'medium' },
      })
    );

    expect(chunks[0]).toEqual({ type: 'text', text: 'Fallback text', done: false });
    expect(chunks[1]).toEqual({ type: 'text', text: '', done: true });
  });

  it('cancels a silent Gemini request on abort and ends the stream quietly', async () => {
    const controller = new AbortController();
    let requestAborted = false;
    // Opens, says one word, then stays silent until its own signal fires, as the SDK does.
    const client = createFakeGeminiTextClient(async function* (params) {
      const signal = params.config?.abortSignal as AbortSignal | undefined;
      yield { candidates: [{ content: { parts: [{ text: 'First' }] } }] };
      if (!signal)
        throw new Error('expected config.abortSignal: AbortSignal | received: undefined');
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          requestAborted = true;
          reject(new Error('Request was aborted.'));
        });
        controller.abort();
      });
    });

    const chunks = await collectChunks(
      generateGeminiTextStream(client, { ...BASE_REQUEST, signal: controller.signal })
    );

    expect(requestAborted).toBe(true);
    expect(chunks).toEqual([{ type: 'text', text: 'First', done: false }]);
  });
});

describe('GeminiProvider generateTextStream delegation', () => {
  afterEach(async () => {
    const { resetGeminiClientCache } =
      await import('../../../../src/services/providers/gemini/client');
    resetGeminiClientCache();
    // The SDK and `providers/gemini/secret` fakes are restored by the global
    // afterEach (support/mocks/module-mocks.ts).
  });

  it('generateTextStream is defined on the provider', async () => {
    const { geminiProvider } = await import('../../../../src/services/providers/gemini/index');
    expect(typeof geminiProvider.generateTextStream).toBe('function');
  });

  it('generateTextStream returns an AsyncIterable', async () => {
    await mockModule('@google/genai/web', () => ({
      GoogleGenAI: class {
        models = {
          generateContentStream: () => Promise.resolve(mockStream()),
        };
      },
    }));

    await mockModule('../../../../src/services/providers/gemini/secret', mockGeminiSecretModule);

    const { geminiProvider } = await import('../../../../src/services/providers/gemini/index');

    if (!geminiProvider.generateTextStream) {
      throw new Error('geminiProvider.generateTextStream must be implemented');
    }

    const iterable = geminiProvider.generateTextStream({
      userId: 'user-1',
      history: [],
      prompt: 'Hi',
      modelName: 'gemini-2.0-flash',
    });

    expect(iterable).toBeDefined();
    expect(typeof (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]).toBe('function');
  });
});
