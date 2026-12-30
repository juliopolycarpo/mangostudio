/**
 * The files of a message reach the providers that replay the turn themselves, in
 * every step of the tool loop and in the same place, so a cached prefix still matches.
 */

import { describe, expect, it } from 'bun:test';

import { streamAnthropicAgentTurn } from '../../../../src/services/providers/anthropic/stream';
import { streamDeepSeekAgentTurn } from '../../../../src/services/providers/deepseek/agent-stream';
import { buildDeepSeekChatMessages } from '../../../../src/services/providers/deepseek/normalizers';
import { streamOAICompatAgentTurn } from '../../../../src/services/providers/openai-compatible/chat-completions-stream';
import type {
  AgentEvent,
  AgentTurnRequest,
  ModelCapabilities,
  ProviderRuntimeAttachment,
} from '../../../../src/services/providers/types';
import { collectAgentEvents } from '../../../support/providers/agent-event-collector';
import { createFakeAnthropicClient } from '../../../support/providers/fake-anthropic-messages';
import {
  chainChunks,
  createFakeChatCompletionsClient,
  stopChunk,
  textDeltaChunk,
} from '../../../support/providers/fake-chat-completions';

const MODEL: ModelCapabilities = { text: true, image: false, streaming: true };
const CLAUDE: ModelCapabilities = {
  ...MODEL,
  imageInput: true,
  pdfInput: true,
  textFileInput: true,
};

function file(
  kind: ProviderRuntimeAttachment['kind'],
  originalName: string,
  mimeType: string,
  content = 'abc'
): ProviderRuntimeAttachment {
  const bytes = new TextEncoder().encode(content);
  return { id: originalName, originalName, mimeType, kind, sizeBytes: bytes.byteLength, bytes };
}

const IMAGE = file('image', 'cat.png', 'image/png');
const PDF = file('pdf', 'report.pdf', 'application/pdf');
const CSV = file('text', 'data.csv', 'text/csv', 'a;b\n1;é');

type SentMessages = Array<{ role: string; content: unknown }>;
type StreamTurn = (
  req: AgentTurnRequest,
  capture: (messages: SentMessages) => void
) => AsyncIterable<AgentEvent>;

const streamAnthropic: StreamTurn = (req, capture) =>
  streamAnthropicAgentTurn(
    createFakeAnthropicClient((params) => capture(params.messages as SentMessages)) as never,
    req
  );

const fakeChat = (capture: (messages: SentMessages) => void) =>
  createFakeChatCompletionsClient((params) => {
    capture(params.messages as SentMessages);
    return Promise.resolve(chainChunks(textDeltaChunk('Done.'), stopChunk()));
  }) as never;

const streamDeepSeek: StreamTurn = (req, capture) =>
  streamDeepSeekAgentTurn(fakeChat(capture), req);
const streamCompatible: StreamTurn = (req, capture) =>
  streamOAICompatAgentTurn(fakeChat(capture), req);

/** The first step of a turn, then the one that answers its tool call, as the tool loop sends them. */
async function runTwoSteps(stream: StreamTurn, first: Partial<AgentTurnRequest>) {
  const sent: SentMessages[] = [];
  const base = { userId: 'u1', modelName: 'model', history: [], ...first };
  const runStep = async (req: AgentTurnRequest) => {
    const events = await collectAgentEvents(stream(req, (messages) => sent.push(messages)));
    const completed = events.find((event) => event.type === 'turn_completed');
    if (!completed?.providerState) {
      throw new Error(
        `expected turn_completed with state | received: ${JSON.stringify(events.at(-1))}`
      );
    }
    return completed.providerState;
  };
  const providerState = await runStep(base);
  await runStep({
    ...base,
    prompt: undefined,
    attachments: undefined,
    providerState,
    toolResults: [{ callId: 'call_1', name: 'read', result: 'ok' }],
  });
  const [step1 = [], step2 = []] = sent;
  return { step1, step2 };
}

const IMAGE_PART = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,YWJj' } };

describe('attachments of an agent turn', () => {
  const cases: ReadonlyArray<{
    name: string;
    stream: StreamTurn;
    request: Partial<AgentTurnRequest>;
    content: unknown;
  }> = [
    {
      name: 'Anthropic gets images, PDFs and text files before the prompt',
      stream: streamAnthropic,
      request: { attachments: [IMAGE, PDF, CSV], modelCapabilities: CLAUDE },
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } },
        {
          type: 'document',
          title: 'report.pdf',
          source: { type: 'base64', media_type: 'application/pdf', data: 'YWJj' },
        },
        {
          type: 'document',
          title: 'data.csv',
          source: { type: 'text', media_type: 'text/plain', data: 'a;b\n1;é' },
        },
        { type: 'text', text: 'Look' },
      ],
    },
    {
      name: 'Anthropic gets no blank text block with a file sent alone',
      stream: streamAnthropic,
      request: { prompt: '', attachments: [IMAGE], modelCapabilities: CLAUDE },
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } },
      ],
    },
    {
      name: 'Anthropic gets a note in place of a PDF over the page limit of a 200k model',
      stream: streamAnthropic,
      request: {
        modelName: 'claude-haiku-4-5-20251001',
        attachments: [{ ...PDF, pdf: { pages: 101, encrypted: false } }],
        modelCapabilities: CLAUDE,
      },
      content:
        'Look\n\n[Attachment "report.pdf" (application/pdf, 3 bytes) was not sent because this model accepts at most 100 PDF pages in one message.]',
    },
    {
      name: 'DeepSeek gets images',
      stream: streamDeepSeek,
      request: { attachments: [IMAGE], modelCapabilities: { ...MODEL, imageInput: true } },
      content: [{ type: 'text', text: 'Look' }, IMAGE_PART],
    },
    {
      name: 'an OpenAI-compatible model known to take images gets them, and a note for the rest',
      stream: streamCompatible,
      request: { attachments: [IMAGE, PDF], modelCapabilities: { ...MODEL, imageInput: true } },
      content: [
        {
          type: 'text',
          text: 'Look\n\n[Attachment "report.pdf" (application/pdf, 3 bytes) was not sent because MangoStudio does not send PDF attachments to this provider.]',
        },
        IMAGE_PART,
      ],
    },
    ...[MODEL, undefined].map((modelCapabilities) => ({
      name: `an OpenAI-compatible model with ${modelCapabilities ? 'no recorded image input' : 'no catalog entry'} gets the note as plain text`,
      stream: streamCompatible,
      request: { attachments: [IMAGE], modelCapabilities },
      content:
        'Look\n\n[Attachment "cat.png" (image/png, 3 bytes) was not sent because MangoStudio does not know whether this model accepts image attachments.]',
    })),
  ];

  it.each(cases)('$name', async ({ stream, request, content }) => {
    const { step1, step2 } = await runTwoSteps(stream, { prompt: 'Look', ...request });

    expect(step1).toEqual([{ role: 'user', content }]);
    expect(step2.slice(0, 1), 'expected the same first message after the tool call').toEqual(step1);
    expect(step2.length).toBeGreaterThan(1);
  });

  it('the DeepSeek text path sends images too', () => {
    const messages = buildDeepSeekChatMessages({
      userId: 'u1',
      modelName: 'deepseek-flash',
      history: [],
      prompt: 'Look',
      attachments: [IMAGE],
      modelCapabilities: { ...MODEL, imageInput: true },
    });

    expect(messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Look' }, IMAGE_PART] },
    ]);
  });
});
