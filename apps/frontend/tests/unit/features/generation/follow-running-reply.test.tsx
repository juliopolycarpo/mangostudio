/**
 * A page that does not stream a reply follows it: after a reload, in a second tab,
 * on another device, or after its own stream dropped. Driven through the real
 * transcript query against a fake hub, with a fake realtime socket.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

import type { Message } from '@mangostudio/shared/chat';
import { en } from '@mangostudio/shared/i18n';
import { CHATS_TOPIC } from '@mangostudio/shared/realtime';
import type { StreamChunk } from '@mangostudio/shared/streaming';
import { useQueryClient } from '@tanstack/react-query';

import { chatFileCheckpointKeys } from '@/features/chat/hooks/use-chat-file-checkpoints';
import { useChatHasTurns } from '@/features/chat/hooks/use-chat-has-turns';
import { chatTodoKeys } from '@/features/chat/hooks/use-chat-todos';
import { getComposerDraft, setComposerDraft } from '@/features/chat/lib/composer-draft-store';
import { findInterruptedTurn } from '@/features/chat/lib/interrupted-turn';
import { forgetRefusedSend } from '@/features/chat/lib/refused-sends';
import { useDeleteChatMutation } from '@/features/chat/queries';
import { ApiError } from '@/lib/utils';

import { act, renderHook, screen, waitFor } from '../../../support/harness/render';
import { FakeRealtimeClient } from '../../../support/mocks/fake-realtime-client';
import { FakeTranscriptApi } from '../../../support/mocks/fake-transcript-api';
import { setTestSession } from '../../../support/setup/auth-client-stub';

let realtime = new FakeRealtimeClient();

void mock.module('@/lib/realtime/realtime-client', () => ({
  bindRealtimeClientToUser: () => undefined,
  getRealtimeClient: () => realtime,
}));

/** The hub's generation routes: one scripted stream per send, and every cancel recorded. */
class FakeGenerationService {
  cancels: string[] = [];
  cancelFailure: Error | null = null;
  stream: (onChunk: (chunk: StreamChunk) => void) => Promise<void> = () => Promise.resolve();
}
let hub = new FakeGenerationService();

void mock.module('@/services/generation-service', () => ({
  respondTextStream: (_body: unknown, onChunk: (chunk: StreamChunk) => void) => hub.stream(onChunk),
  startExternalReviewStream: () => Promise.reject(new Error('not scripted')),
  cancelInterruptedTurn: (chatId: string, messageId: string) => {
    hub.cancels.push(`${chatId}/${messageId}`);
    return hub.cancelFailure ? Promise.reject(hub.cancelFailure) : Promise.resolve();
  },
  dismissInterruptedTurn: () => Promise.resolve(),
}));

const { useTextGeneration } =
  await import('../../../../src/features/generation/hooks/use-text-generation');
const { useOptimisticMessages } =
  await import('../../../../src/features/generation/hooks/use-optimistic-messages');
const { useChatPageMessages } =
  await import('../../../../src/features/chat/hooks/use-chat-page-state');
const { DEFAULT_CHAT_TITLE_SETTINGS, DEFAULT_CONTEXT_SETTINGS } =
  await import('../../../../src/hooks/use-global-settings');
const { resetRealtimeInvalidations } = await import('@/lib/realtime/use-realtime-invalidation');

const CHAT_ID = 'chat-1';
type Generation = Parameters<typeof useTextGeneration>[0];

const CHATS = {
  currentChatId: CHAT_ID,
  currentChat: { id: CHAT_ID, title: 'Existing chat', createdAt: 1, updatedAt: 1 },
  loadChats: () => Promise.resolve(),
  updateChat: () => Promise.resolve(),
} as unknown as Generation['chats'];

let api: FakeTranscriptApi;

beforeEach(() => {
  resetRealtimeInvalidations();
  forgetRefusedSend(CHAT_ID);
  realtime = new FakeRealtimeClient();
  hub = new FakeGenerationService();
  setTestSession({ user: { id: 'user-1' } });
});

afterEach(() => {
  jest.useRealTimers();
  mock.restore();
  api.restore();
});

function serve(total: number) {
  api = new FakeTranscriptApi({ chatId: CHAT_ID, total }).install();
}

function renderPage() {
  return renderHook(() => {
    const optimistic = useOptimisticMessages();
    const generation = useTextGeneration({
      chats: CHATS,
      getActiveModel: () => 'test-model',
      optimistic,
      contextSettings: DEFAULT_CONTEXT_SETTINGS,
      chatTitleSettings: DEFAULT_CHAT_TITLE_SETTINGS,
      currentChatId: CHAT_ID,
      getAgentSelection: () => ({ agentId: 'default' }),
    });
    return {
      generation,
      messages: useChatPageMessages({ chatId: CHAT_ID }).messages,
      hasTurns: useChatHasTurns(CHAT_ID),
      queryClient: useQueryClient(),
      deletion: useDeleteChatMutation(),
    };
  }).result;
}

type Page = ReturnType<typeof renderPage>;

function describePage(page: Page): string {
  const rows = page.current.messages.map((row: Message) => row.text || '(empty)').join(' | ');
  return `${page.current.generation.isGenerating ? 'answering' : 'idle'}: ${rows}`;
}

/** Fails as `expected: idle: msg-001 | received: answering: msg-001`. */
async function expectPage(page: Page, expected: string) {
  await waitFor(() => expect(describePage(page)).toBe(expected));
}

const signalChats = () =>
  act(() => realtime.invalidate({ type: 'invalidate', topic: CHATS_TOPIC }));

/** Another page's turn, as the hub stores it when it accepts the send. */
function startTurnElsewhere() {
  api.appendMessage();
  api.appendMessage();
  api.updateMessage(4, { isGenerating: true, text: 'first words' });
}
const endTurnElsewhere = () => api.updateMessage(4, { isGenerating: false, text: 'the answer' });

describe('a page that did not start the reply', () => {
  it('shows the reply as running after a reload, and its end when the hub announces it', async () => {
    serve(2);
    startTurnElsewhere();
    const page = renderPage();
    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');
    expect(page.current.generation.isReplyStreamedHere).toBe(false);

    endTurnElsewhere();
    await signalChats();

    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | the answer');
  });

  it('shows the question and the running reply of a turn started in another tab', async () => {
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');

    startTurnElsewhere();
    await signalChats();

    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');
  });

  it('reads nothing of a chat it is deleting, although the hub announces the delete first', async () => {
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    const readsBefore = api.requests.length;
    const answer = Promise.withResolvers<Response>();
    const served = globalThis.fetch;
    const fetching = spyOn(globalThis, 'fetch').mockImplementation(((input, init) =>
      new Request(input, init).method === 'DELETE'
        ? answer.promise
        : served(input, init)) as typeof fetch);

    act(() => page.current.deletion.mutate(CHAT_ID));
    await waitFor(() => expect(page.current.deletion.isPending).toBe(true));
    await signalChats();
    expect(api.requests.length, 'expected no read of a chat being deleted').toBe(readsBefore);

    answer.resolve(Response.json({ code: 'INTERNAL_ERROR', error: 'boom' }, { status: 500 }));
    await waitFor(() => expect(page.current.deletion.isError).toBe(true));
    startTurnElsewhere();
    await signalChats();
    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');
    fetching.mockRestore();
  });

  it('reads what it missed once the socket is back, and not when nothing can be missing', async () => {
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    const readsBefore = api.requests.length;

    await act(() => realtime.acknowledge(CHATS_TOPIC, Date.now() - 60_000));
    expect(api.requests.length, 'expected no read behind an ack older than the data').toBe(
      readsBefore
    );

    startTurnElsewhere();
    endTurnElsewhere();
    await act(() => realtime.acknowledge(CHATS_TOPIC, Date.now() + 1));
    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | the answer');
  });

  it('reads the todos and the Revert buttons again, but not of the chat it streams', async () => {
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    const { queryClient } = page.current;
    const stale = () =>
      [CHAT_ID, 'chat-2'].flatMap((chatId) =>
        [chatTodoKeys.detail(chatId), chatFileCheckpointKeys.detail(chatId)].filter(
          (queryKey) => queryClient.getQueryState(queryKey)?.isInvalidated
        )
      );
    const readAll = () => {
      for (const chatId of [CHAT_ID, 'chat-2']) {
        queryClient.setQueryData(chatTodoKeys.detail(chatId), { todos: [], updatedAt: 1 });
        queryClient.setQueryData(chatFileCheckpointKeys.detail(chatId), { checkpoints: [] });
      }
    };

    readAll();
    await signalChats();
    expect(stale()).toHaveLength(4);

    readAll();
    hub.stream = () => new Promise(() => undefined);
    await act(async () => {
      void page.current.generation.handleRespond('streamed here');
      await Promise.resolve();
    });
    await signalChats();
    expect(stale()).toEqual([
      ['chat-todos', 'chat-2'],
      ['chat-file-checkpoints', 'chat-2'],
    ]);
  });

  it('stops the reply by its stored id', async () => {
    serve(2);
    startTurnElsewhere();
    const page = renderPage();
    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');

    endTurnElsewhere();
    act(() => page.current.generation.handleStop());

    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | the answer');
    expect(hub.cancels).toEqual(['chat-1/m-004']);
  });

  it.each([
    { failure: 'a conflict, since the reply had ended', code: 'CONFLICT', toasts: 0 },
    { failure: 'any other refusal', code: 'INTERNAL', toasts: 1 },
  ])('says so once when a stop fails, except on $failure', async ({ code, toasts }) => {
    spyOn(console, 'warn').mockImplementation(() => undefined);
    serve(2);
    startTurnElsewhere();
    hub.cancelFailure = new ApiError({ error: '', code });
    const page = renderPage();
    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');

    await act(async () => {
      page.current.generation.handleStop();
      await Promise.resolve();
    });

    expect(screen.queryAllByText(en.chat.stopFailed)).toHaveLength(toasts);
  });
});

describe('a page whose event connection is lost', () => {
  /** Lets due timers and the requests behind them run on the fake clock. */
  async function advance(ms: number) {
    await act(async () => {
      jest.advanceTimersByTime(ms);
      for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
        jest.advanceTimersByTime(0);
      }
    });
  }

  function setHidden(hidden: boolean) {
    spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible');
    act(() => void window.dispatchEvent(new Event('visibilitychange')));
  }

  it('reads at a slow pace while the reply runs, and stops reading once it has ended', async () => {
    jest.useFakeTimers();
    serve(2);
    startTurnElsewhere();
    const page = renderPage();
    await advance(1);
    expect(describePage(page)).toBe('answering: msg-001 | msg-002 | msg-003 | first words');
    expect(api.requests).toHaveLength(1);

    await advance(14_000);
    expect(api.requests).toHaveLength(1);

    endTurnElsewhere();
    await advance(1_000);
    await advance(1);
    expect(describePage(page)).toBe('idle: msg-001 | msg-002 | msg-003 | the answer');

    const readsAtTheEnd = api.requests.length;
    await advance(60_000);
    expect(api.requests).toHaveLength(readsAtTheEnd);
  });

  it('does not read while hidden, and reads at once when it is shown again', async () => {
    jest.useFakeTimers();
    serve(2);
    startTurnElsewhere();
    const page = renderPage();
    await advance(1);
    setHidden(true);

    endTurnElsewhere();
    await advance(60_000);
    expect(api.requests).toHaveLength(1);

    setHidden(false);
    await advance(1);
    await advance(1);
    expect(describePage(page)).toBe('idle: msg-001 | msg-002 | msg-003 | the answer');
  });
});

describe('a page that streams the reply itself', () => {
  const ids: StreamChunk[] = [
    { type: 'user_message_id', messageId: 'm-003', done: false },
    { type: 'assistant_message_id', messageId: 'm-004', done: false },
  ];

  it('reads nothing on signals until its stream drops, then follows the reply and can stop it', async () => {
    spyOn(console, 'error').mockImplementation(() => undefined);
    let drop!: (error: Error) => void;
    hub.stream = (onChunk) => {
      startTurnElsewhere();
      for (const chunk of ids) onChunk(chunk);
      onChunk({ type: 'text', text: 'streamed here', done: false });
      return new Promise((_resolve, reject) => {
        drop = reject;
      });
    };
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    const readsBefore = api.requests.length;

    let turn!: Promise<boolean>;
    await act(async () => {
      turn = page.current.generation.handleRespond('msg-003');
      await Promise.resolve();
    });
    await signalChats();
    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | streamed here');
    expect(page.current.generation.isReplyStreamedHere).toBe(true);
    expect(api.requests).toHaveLength(readsBefore);

    await act(async () => {
      drop(new Error('network error'));
      await turn;
    });
    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');

    act(() => page.current.generation.handleStop());
    expect(hub.cancels).toEqual(['chat-1/m-004']);
  });

  it('keeps the rows of a send made while the transcript is being read', async () => {
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    api.hold();
    let read!: Promise<void>;
    hub.stream = (onChunk) => {
      startTurnElsewhere();
      for (const chunk of ids) onChunk(chunk);
      onChunk({ type: 'text', text: 'streamed here', done: false });
      return new Promise(() => undefined);
    };
    await act(async () => {
      read = realtime.invalidate({ type: 'invalidate', topic: CHATS_TOPIC });
      void page.current.generation.handleRespond('msg-003');
      await Promise.resolve();
    });

    await act(async () => {
      api.release();
      await read;
    });

    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | streamed here');
  });

  it.each([
    { chat: 'the new chat it was sent in', stored: 0, history: '' },
    { chat: 'a chat still being opened', stored: 2, history: 'msg-001 | msg-002 | ' },
  ])(
    'shows a message and its reply in $chat when the first read lands without them',
    async ({ stored, history }) => {
      serve(stored);
      api.hold();
      const page = renderPage();
      let onChunk!: (chunk: StreamChunk) => void;
      hub.stream = (receive) => {
        onChunk = receive;
        return new Promise(() => undefined);
      };
      await act(async () => {
        void page.current.generation.handleRespond('first question');
        await Promise.resolve();
      });

      await act(async () => {
        api.release();
        await Bun.sleep(0);
      });
      await expectPage(page, `answering: ${history}first question | (empty)`);

      act(() => {
        for (const chunk of ids) onChunk(chunk);
        onChunk({ type: 'text', text: 'streamed here', done: false });
      });
      await expectPage(page, `answering: ${history}first question | streamed here`);
    }
  );

  it('shows a message once when the first read already has it', async () => {
    serve(2);
    api.hold();
    const page = renderPage();
    hub.stream = () => new Promise(() => undefined);
    await act(async () => {
      void page.current.generation.handleRespond('msg-003');
      await Promise.resolve();
    });

    startTurnElsewhere();
    await act(async () => {
      api.release();
      await Bun.sleep(0);
    });

    await expectPage(page, 'answering: msg-001 | msg-002 | msg-003 | first words');
  });

  it('keeps the card of a refused send through later reads, until the next send', async () => {
    hub.stream = (onChunk) => {
      onChunk({ type: 'error', error: 'refused by the hub', done: true });
      return Promise.resolve();
    };
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    await act(async () => {
      await page.current.generation.handleRespond('refused prompt');
    });
    await expectPage(page, 'idle: msg-001 | msg-002 | refused prompt | refused by the hub');

    startTurnElsewhere();
    endTurnElsewhere();
    await signalChats();
    await expectPage(
      page,
      'idle: msg-001 | msg-002 | msg-003 | the answer | refused prompt | refused by the hub'
    );

    hub.stream = (onChunk) => {
      onChunk({ type: 'user_message_id', messageId: 'm-005', done: false });
      return Promise.resolve();
    };
    await act(async () => {
      await page.current.generation.handleRespond('next');
    });
    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | the answer');
  });
});

describe('a page whose hub went away', () => {
  const lost = en.errors.connectionLost;

  beforeEach(() => {
    spyOn(console, 'error').mockImplementation(() => undefined);
    setComposerDraft(CHAT_ID, '');
  });

  async function send(page: Page, prompt: string): Promise<boolean> {
    let sent!: boolean;
    await act(async () => {
      sent = await page.current.generation.handleRespond(prompt);
    });
    return sent;
  }

  const unanswered = [
    ['nothing answers', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the hub closes before it names the message', () => Promise.resolve()],
  ] as const;

  it.each(unanswered)('gives the message back when %s', async (_case, stream) => {
    hub.stream = stream;
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    setComposerDraft(CHAT_ID, 'typed since');

    // False is what makes the composer put the attachments back.
    expect(await send(page, 'my question')).toBe(false);

    expect(getComposerDraft(CHAT_ID)).toBe('my question\n\ntyped since');
    await signalChats();
    await waitFor(() =>
      expect(page.current.messages.map((row) => row.text)).toContain('my question')
    );
    expect(page.current.messages.at(-1)?.parts?.at(-1)).toEqual({ type: 'error', text: lost });
    expect(getComposerDraft(CHAT_ID)).toBe('my question\n\ntyped since');
  });

  it('takes the message out of the composer when the hub turns out to have it', async () => {
    hub.stream = () => Promise.reject(new TypeError('network error'));
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    api.hold();
    await send(page, 'msg-003');
    expect(getComposerDraft(CHAT_ID)).toBe('msg-003');
    setComposerDraft(CHAT_ID, 'msg-003\n\ntyped since');

    startTurnElsewhere();
    endTurnElsewhere();
    api.release();
    await signalChats();

    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | the answer');
    expect(getComposerDraft(CHAT_ID)).toBe('typed since');
  });

  it('says at once that a reply was cut off, and shows the stored one when the hub is back', async () => {
    // A hub that shuts down ends the response without an error and without `done`.
    hub.stream = (onChunk) => {
      startTurnElsewhere();
      onChunk({ type: 'user_message_id', messageId: 'm-003', done: false });
      onChunk({ type: 'assistant_message_id', messageId: 'm-004', done: false });
      onChunk({ type: 'text', text: 'half a re', done: false });
      return Promise.resolve();
    };
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    api.hold();

    expect(await send(page, 'msg-003')).toBe(true);

    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | half a re');
    expect(page.current.messages.at(-1)?.parts?.at(-1)).toEqual({ type: 'error', text: lost });
    expect(getComposerDraft(CHAT_ID)).toBe('');

    endTurnElsewhere();
    api.release();
    await signalChats();
    await expectPage(page, 'idle: msg-001 | msg-002 | msg-003 | the answer');
  });
});

describe('a page whose send the hub refused', () => {
  beforeEach(() => {
    spyOn(console, 'error').mockImplementation(() => undefined);
    hub.stream = () => Promise.reject(new ApiError({ error: 'refused by the hub' }));
  });

  async function sendRefused(page: Page) {
    await act(async () => {
      await page.current.generation.handleRespond('refused prompt');
    });
  }

  it('still offers to resume the turn that was interrupted before it', async () => {
    serve(2);
    api.updateMessage(2, {
      parts: [
        {
          type: 'turn_checkpoint',
          version: 1,
          turnId: 'turn-1',
          status: 'interrupted',
          reasonCode: 'server_restart',
          sequence: 1,
          startedAt: 1,
          checkpointedAt: 2,
          provider: 'openai',
          modelName: 'gpt-test',
          agentId: 'default',
          lastAssistantText: 'msg-002',
          todoSnapshot: [],
          completedCalls: [],
          incompleteCalls: [],
        },
      ],
    });
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');

    await sendRefused(page);

    await expectPage(page, 'idle: msg-001 | msg-002 | refused prompt | refused by the hub');
    const offered = findInterruptedTurn(page.current.messages)?.messageId;
    expect(offered, `expected the interrupted turn: m-002 | received: ${offered}`).toBe('m-002');
  });

  it('leaves environment and agent open when it was the first message', async () => {
    serve(0);
    const page = renderPage();
    await waitFor(() => expect(page.current.hasTurns).toBe(false));

    await sendRefused(page);
    await signalChats();

    await expectPage(page, 'idle: refused prompt | refused by the hub');
    expect(
      page.current.hasTurns,
      `(useChatHasTurns with only a refused send): expected: false | received: ${page.current.hasTurns}`
    ).toBe(false);
  });

  it('shows a later turn of another page below the refusal', async () => {
    serve(2);
    const page = renderPage();
    await expectPage(page, 'idle: msg-001 | msg-002');
    await sendRefused(page);

    startTurnElsewhere();
    endTurnElsewhere();
    api.updateMessage(3, { timestamp: Date.now() + 1_000 });
    api.updateMessage(4, { timestamp: Date.now() + 1_001 });
    await signalChats();

    await expectPage(
      page,
      'idle: msg-001 | msg-002 | refused prompt | refused by the hub | msg-003 | the answer'
    );
  });
});
