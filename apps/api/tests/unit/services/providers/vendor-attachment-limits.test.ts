/**
 * OpenAI and Gemini reject a whole request over one of their file limits. The file
 * that breaks one must stay out of the request, with a note that says why.
 */
import { describe, expect, it } from 'bun:test';

import { CHATGPT_RESPONSES_POLICY } from '../../../../src/services/providers/chatgpt';
import { streamAgentTurnWithResponses } from '../../../../src/services/providers/core/responses-protocol/stream';
import { streamGeminiAgentTurn } from '../../../../src/services/providers/gemini/interactions-stream';
import { generateGeminiText } from '../../../../src/services/providers/gemini/text';
import { generateChatCompletionText } from '../../../../src/services/providers/openai/chat-completions';
import {
  streamAgentTurnWithResponsesAPI,
  streamWithResponsesAPI,
} from '../../../../src/services/providers/openai/responses-stream';
import type {
  AgentTurnRequest,
  ProviderRuntimeAttachment,
} from '../../../../src/services/providers/types';
import { createFakeGeminiInteractionsClient } from '../../../support/providers/fake-gemini-interactions';

type LimitedRequest = AgentTurnRequest & { prompt: string };

/** Named fake: a vendor client that keeps the request it is given and answers none. */
class RequestCapturingClient {
  sent: Record<string, unknown> | undefined;

  private readonly create = (params: unknown): Promise<never> => {
    this.sent = params as Record<string, unknown>;
    return Promise.reject(new Error('request captured'));
  };

  readonly openai = {
    responses: { create: this.create },
    chat: { completions: { create: this.create } },
  } as never;
  readonly gemini = {
    ...createFakeGeminiInteractionsClient(this.create),
    models: { generateContent: this.create },
  } as never;
}

type Route = (client: RequestCapturingClient, req: LimitedRequest) => Promise<unknown>;

async function drain(source: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of source) void _event;
}

const ROUTES = {
  'OpenAI agent turn': ({ openai }, req) => drain(streamAgentTurnWithResponsesAPI(openai, req)),
  'OpenAI reasoning text': ({ openai }, req) => drain(streamWithResponsesAPI(openai, req)),
  'OpenAI chat text': ({ openai }, req) => generateChatCompletionText(openai, req, 'empty'),
  'ChatGPT agent turn': ({ openai }, req) =>
    drain(streamAgentTurnWithResponses(openai, req, CHATGPT_RESPONSES_POLICY)),
  'Gemini agent turn': ({ gemini }, req) => drain(streamGeminiAgentTurn(req, gemini)),
  'Gemini text': ({ gemini }, req) => generateGeminiText(gemini, req),
} satisfies Record<string, Route>;

/** The notes about unsent files in the request a route sends, without their common frame. */
async function readNotes(
  route: keyof typeof ROUTES,
  modelName: string,
  attachments: ProviderRuntimeAttachment[]
): Promise<string[]> {
  const client = new RequestCapturingClient();
  await ROUTES[route](client, {
    userId: 'u1',
    modelName,
    history: [],
    prompt: 'Look',
    attachments,
  }).catch(() => undefined);
  if (!client.sent) throw new Error(`(${route}): expected a request | received: none`);

  const texts: string[] = [];
  JSON.stringify(client.sent, (_key, value: unknown) => {
    if (typeof value !== 'string') return value;
    if (value.includes('[Attachment ')) texts.push(value);
    return '';
  });
  return texts.flatMap((text) =>
    [...text.matchAll(/\[Attachment "([^"]+)" [^\]]*? because ([^\]]+)\.\]/g)].map(
      ([, name, reason]) => `${name}: ${reason}`
    )
  );
}

const MEGABYTE = 1_000_000;

function file(
  kind: 'image' | 'pdf' | 'text',
  originalName: string,
  byteLength: number,
  facts: Partial<ProviderRuntimeAttachment> = {}
): ProviderRuntimeAttachment {
  return {
    id: originalName,
    originalName,
    mimeType: { image: 'image/png', pdf: 'application/pdf', text: 'text/plain' }[kind],
    kind,
    sizeBytes: byteLength,
    bytes: new Uint8Array(byteLength),
    ...facts,
  };
}

const image = (width: number, height: number) =>
  file('image', 'photo.png', 30, { imageSize: { width, height } });

describe('documented file limits', () => {
  it.each(['OpenAI agent turn', 'OpenAI reasoning text'] as const)(
    '%s takes 50 MB of PDF and text files together',
    async (route) => {
      const files = [
        file('pdf', 'a.pdf', 20 * MEGABYTE),
        file('text', 'b.txt', 20 * MEGABYTE),
        file('pdf', 'over.pdf', 10 * MEGABYTE + 10),
        file('pdf', 'fits.pdf', 9 * MEGABYTE),
      ];

      expect(await readNotes(route, 'gpt-5.5', files)).toEqual([
        'over.pdf: this provider accepts at most 50 MB of PDF and text files in one message',
      ]);
    }
  );

  it.each(['Gemini agent turn', 'Gemini text'] as const)(
    '%s takes PDFs of 1000 pages and 50 MB in base64 together',
    async (route) => {
      const pages = (count: number) => ({ pdf: { pages: count, encrypted: false } });
      const files = [
        file('pdf', 'long.pdf', 30, pages(1001)),
        file('pdf', 'a.pdf', 20 * MEGABYTE, pages(1000)),
        file('pdf', 'big.pdf', 18 * MEGABYTE, pages(1000)),
        file('pdf', 'locked.pdf', 30, { pdf: { encrypted: true } }),
        file('text', 'b.txt', 18 * MEGABYTE),
      ];

      expect(await readNotes(route, 'gemini-4-carbon', files)).toEqual([
        'long.pdf: it has 1001 pages and this provider accepts at most 1000 in a PDF',
        'big.pdf: this provider accepts at most 37.5 MB of PDF files in one message',
      ]);
    }
  );

  it('Gemini takes 100 MB in a request, with room left for the conversation', async () => {
    const files = ['a', 'b', 'c', 'over'].map((name) => file('image', name, 20 * MEGABYTE));

    expect(await readNotes('Gemini agent turn', 'gemini-4-carbon', files)).toEqual([
      'over: this provider accepts at most 67.5 MB of files in one message',
    ]);
  });

  it.each([
    // 30,000 patches of 32 by 32 pixels are 6400x4800.
    { modelName: 'gpt-5.6-sol', size: [6400, 4800], fits: true },
    { modelName: 'gpt-5.6-sol', size: [6401, 4800], fits: false },
    { modelName: 'gpt-6-astra', size: [8064, 6048], fits: false },
    // Scaled to 65,535 pixels on its longer side first.
    { modelName: 'gpt-6-astra', size: [131_070, 800], fits: true },
    // Scales the image down itself.
    { modelName: 'gpt-5.5', size: [8064, 6048], fits: true },
    // How it sizes images is not documented.
    { modelName: 'gpt-6.2-sol', size: [8064, 6048], fits: true },
  ])('OpenAI $modelName, an image of $size: fits is $fits', async ({ modelName, size, fits }) => {
    const [width = 0, height = 0] = size;
    const expected = fits
      ? []
      : [
          `photo.png: it measures ${width}x${height} pixels and this model accepts at most 30 megapixels`,
        ];

    expect(await readNotes('OpenAI agent turn', modelName, [image(width, height)])).toEqual(
      expected
    );
    expect(await readNotes('OpenAI chat text', modelName, [image(width, height)])).toEqual(
      expected
    );
  });

  it('ChatGPT documents no limit, so the backend decides', async () => {
    expect(await readNotes('ChatGPT agent turn', 'gpt-5.6-sol', [image(8064, 6048)])).toEqual([]);
  });
});
