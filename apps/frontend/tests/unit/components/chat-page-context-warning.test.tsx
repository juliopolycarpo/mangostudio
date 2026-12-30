import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import type { Message } from '@mangostudio/shared/chat';
import { en } from '@mangostudio/shared/i18n';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { externalAgentDescriptor } from '../../support/fixtures/external-agent-descriptor';
import { setTestSession } from '../../support/setup/auth-client-stub';

const actualQueries = await import('../../../src/features/chat/queries');

let transcript: Message[] = [];
let isTranscriptFetching = false;

void mock.module('../../../src/features/chat/queries', () => ({
  ...actualQueries,
  useMessagesQuery: () => ({
    data: { pages: [{ messages: transcript, contextInfo: null }] },
    status: 'success',
    isFetching: isTranscriptFetching,
  }),
}));

function WorkspaceRailStub({ chatId }: { chatId: string }) {
  return <div data-testid="workspace-rail">{chatId}</div>;
}

void mock.module('../../../src/features/workspace/rail/WorkspaceRail', () => ({
  WorkspaceRail: WorkspaceRailStub,
}));

function PinnedTodoPanelStub({ chatId }: { chatId: string | null }) {
  return <div data-testid="pinned-todos">{chatId}</div>;
}

void mock.module('../../../src/features/chat/components/PinnedTodoPanel', () => ({
  PinnedTodoPanel: PinnedTodoPanelStub,
}));

function WorkspaceHubStub({ chatId }: { chatId: string | null }) {
  return <div data-testid="workspace-hub">{chatId}</div>;
}

// The empty-state hub links into the library and the environments umbrella, so
// the real one needs a router. Stubbed for the same reason the rail is: this
// file is about the context warning, not about what an empty chat shows.
void mock.module('../../../src/features/home/WorkspaceHub', () => ({
  WorkspaceHub: WorkspaceHubStub,
}));

// After the mock, never before: a static import is evaluated first and would
// bind ChatPage to the real queries and rail components.
const { ChatPage } = await import('../../../src/features/chat/ChatPage');
const { DEFAULT_CONTEXT_SETTINGS } = await import('../../../src/hooks/use-global-settings');
const { ApiError } = await import('../../../src/lib/utils');
const { render } = await import('../../support/harness/render');

beforeEach(() => {
  transcript = [];
  isTranscriptFetching = false;
  setTestSession({ user: { id: 'user-1', name: 'Taylor Tester' } });
});

function renderChatPage(overrides: Partial<React.ComponentProps<typeof ChatPage>> = {}) {
  const props: React.ComponentProps<typeof ChatPage> = {
    chatId: 'chat-1',
    onSubmit: jest.fn(),
    disabled: false,
    isGenerating: false,
    isReplyStreamedHere: false,
    onStop: jest.fn(),
    thinking: null,
    contextInfo: {
      estimatedInputTokens: 90_000,
      contextLimit: 100_000,
      estimatedUsageRatio: 0.9,
      mode: 'replay',
      severity: 'warning',
    },
    fallbackNotice: null,
    seedContextInfo: jest.fn(),
    contextSettings: DEFAULT_CONTEXT_SETTINGS,
    isContextActionPending: false,
    onCompactCurrentChat: jest.fn().mockResolvedValue(undefined),
    onStartSummarizedChat: jest.fn().mockResolvedValue(undefined),
    onResumeInterruptedTurn: jest.fn().mockResolvedValue(undefined),
    onDismissInterruptedTurn: jest.fn().mockResolvedValue(undefined),
    imageToolIntent: false,
    onImageToolIntentChange: jest.fn(),
    ...overrides,
  };

  return { ...render(<ChatPage {...props} />), props };
}

/** The transcript while a reply is written, and the same one once it has ended. */
function replyRow(isGenerating: boolean, id = 'reply-1'): Message[] {
  return [
    {
      id,
      chatId: 'chat-1',
      role: 'ai',
      text: 'Working',
      timestamp: 1,
      isGenerating,
      interactionMode: 'agent',
    },
  ];
}

/** Renders the page while it streams a reply, then ends the reply on it. */
function renderAfterWatchedReply(overrides: Partial<React.ComponentProps<typeof ChatPage>>) {
  transcript = replyRow(true);
  const page = renderChatPage({ ...overrides, isGenerating: true, isReplyStreamedHere: true });
  transcript = replyRow(false);
  page.props.isGenerating = false;
  page.props.isReplyStreamedHere = false;
  page.rerender(<ChatPage {...page.props} />);
  return page;
}

describe('ChatPage context warning', () => {
  it('blocks submission until the user chooses to continue', async () => {
    const user = userEvent.setup();
    renderChatPage();

    await user.type(screen.getByRole('textbox'), 'hello');

    const sendButton = screen.getByRole('button', { name: 'Send' });
    expect(sendButton).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Continue anyway' }));

    expect(sendButton).toBeEnabled();
  });

  // Two stacked callouts are taller than a phone. A dock that grows with them
  // pushes the composer off the screen, so the notices scroll in a region of
  // their own and the composer stays outside it.
  it('keeps the notices in a capped scroll region that leaves the composer out', () => {
    renderChatPage();

    const region = screen
      .getByRole('button', { name: 'Continue anyway' })
      .closest('.overflow-y-auto');
    expect(region).not.toBeNull();
    expect(region?.className).toContain('max-h-[60dvh]');
    expect(region).not.toContainElement(screen.getByTestId('composer'));
  });

  it('does not show the warning when compaction prompts are turned off', async () => {
    const user = userEvent.setup();
    renderChatPage({
      contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: 'off' },
    });

    await user.type(screen.getByRole('textbox'), 'hello');

    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('shows the workspace rail and falls back to the pinned panel when the rail hides todos', () => {
    const { props, rerender } = renderChatPage({
      workdir: '/srv/projects/mangostudio',
    });
    expect(screen.getByTestId('workspace-rail')).toHaveTextContent('chat-1');
    expect(screen.queryByTestId('pinned-todos')).not.toBeInTheDocument();

    rerender(
      <ChatPage
        {...props}
        workspaceSettings={{
          ...DEFAULT_WORKSPACE_SETTINGS,
          sidePanel: {
            ...DEFAULT_WORKSPACE_SETTINGS.sidePanel,
            visiblePanelIds: ['git'],
          },
        }}
      />
    );
    expect(screen.getByTestId('pinned-todos')).toHaveTextContent('chat-1');
  });
});

const EXTERNAL_COMPOSER = {
  runner: { kind: 'external', targetId: 'codex' },
  externalDescriptor: externalAgentDescriptor(),
} as const;

describe('ChatPage before the model catalog answers', () => {
  const quiet = { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: 'off' as const };

  it('lets the prompt be typed but not sent until the model resolves', async () => {
    const user = userEvent.setup();
    const { props, rerender } = renderChatPage({ contextSettings: quiet, isModelResolving: true });

    await user.type(screen.getByRole('textbox'), 'hello{Enter}');

    const sends = (props.onSubmit as ReturnType<typeof jest.fn>).mock.calls.length;
    expect(sends, `expected sends with an unresolved model: 0 | received: ${sends}`).toBe(0);
    expect(screen.getByRole('textbox')).toHaveValue('hello');
    expect(
      screen.getByRole('button', { name: 'Send' }),
      'expected Send to be disabled while the catalog has not answered'
    ).toBeDisabled();

    rerender(<ChatPage {...props} isModelResolving={false} />);

    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('starts one summarized chat when the settings ask for a new chat', async () => {
    const { props, rerender } = renderAfterWatchedReply({
      contextSettings: {
        ...DEFAULT_CONTEXT_SETTINGS,
        compactionBehavior: 'continue_with_summary_new_chat',
      },
    });

    expect(await screen.findByText(en.chat.context.summarizedChatSuccess)).toBeInTheDocument();
    rerender(<ChatPage {...props} onStartSummarizedChat={props.onStartSummarizedChat} />);

    expect(props.onStartSummarizedChat).toHaveBeenCalledTimes(1);
    expect(props.onCompactCurrentChat).not.toHaveBeenCalled();
  });

  it('names the summarized chat when the user had already left it', async () => {
    renderAfterWatchedReply({
      contextSettings: {
        ...DEFAULT_CONTEXT_SETTINGS,
        compactionBehavior: 'continue_with_summary_new_chat',
      },
      onStartSummarizedChat: jest.fn().mockResolvedValue('Release notes'),
    });

    expect(
      await screen.findByText(
        en.chat.context.summarizedChatReady.replace('{title}', 'Release notes')
      )
    ).toBeInTheDocument();
  });

  it.each([
    ['auto_compact_current_chat', 'onCompactCurrentChat'],
    ['continue_with_summary_new_chat', 'onStartSummarizedChat'],
  ] as const)('shows the reason the hub gave when %s fails', async (compactionBehavior, action) => {
    const reason = '401 Incorrect API key provided.';
    renderAfterWatchedReply({
      contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior },
      [action]: () => Promise.reject(new ApiError({ error: reason })),
    });

    expect(await screen.findByText(reason)).toBeInTheDocument();
  });

  it.each([
    ['succeeds', () => Promise.resolve(), en.chat.context.compactedSuccess],
    ['fails', () => Promise.reject(new ApiError({ error: 'No credit.' })), 'No credit.'],
  ] as const)('names the chat when its compaction %s', async (_outcome, action, message) => {
    renderAfterWatchedReply({
      chatTitle: 'Release notes',
      contextSettings: {
        ...DEFAULT_CONTEXT_SETTINGS,
        compactionBehavior: 'auto_compact_current_chat',
      },
      onCompactCurrentChat: action,
    });

    expect(await screen.findByText(`“Release notes”: ${message}`)).toBeInTheDocument();
  });

  it('holds an automatic compaction until the model resolves, then runs it', async () => {
    const auto = {
      ...DEFAULT_CONTEXT_SETTINGS,
      compactionBehavior: 'auto_compact_current_chat' as const,
    };
    const { props, rerender } = renderAfterWatchedReply({
      contextSettings: auto,
      isModelResolving: true,
    });

    const early = (props.onCompactCurrentChat as ReturnType<typeof jest.fn>).mock.calls.length;
    expect(early, `expected compactions with an unresolved model: 0 | received: ${early}`).toBe(0);

    rerender(<ChatPage {...props} isModelResolving={false} />);

    await waitFor(() => expect(props.onCompactCurrentChat).toHaveBeenCalledTimes(1));
  });

  it('holds an external turn while a deferred automatic compaction waits for the model', async () => {
    const user = userEvent.setup();
    const auto = {
      ...DEFAULT_CONTEXT_SETTINGS,
      compactionBehavior: 'auto_compact_current_chat' as const,
    };
    const { props, rerender } = renderAfterWatchedReply({
      contextSettings: auto,
      isModelResolving: true,
      composer: EXTERNAL_COMPOSER,
    });

    await user.type(screen.getByRole('textbox'), 'hello{Enter}');

    const sends = (props.onSubmit as ReturnType<typeof jest.fn>).mock.calls.length;
    expect(sends, `expected external sends before the compaction ran: 0 | received: ${sends}`).toBe(
      0
    );
    expect(
      screen.getByRole('button', { name: 'Send' }),
      'expected Send disabled while the automatic compaction waits on the catalog'
    ).toBeDisabled();

    rerender(<ChatPage {...props} isModelResolving={false} />);

    await waitFor(() => expect(props.onCompactCurrentChat).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('does not hold an external turn when no automatic action is waiting', async () => {
    const user = userEvent.setup();
    renderChatPage({ contextSettings: quiet, isModelResolving: true, composer: EXTERNAL_COMPOSER });

    await user.type(screen.getByRole('textbox'), 'hello');

    expect(
      screen.getByRole('button', { name: 'Send' }),
      'expected Send enabled for an external runner with nothing waiting on the catalog'
    ).toBeEnabled();
  });

  it('lets an external runner continue past the warning while the catalog loads', async () => {
    const user = userEvent.setup();
    renderChatPage({ isModelResolving: true, composer: EXTERNAL_COMPOSER });

    await user.type(screen.getByRole('textbox'), 'hello');

    const continueButton = screen.getByRole('button', { name: 'Continue anyway' });
    expect(
      continueButton,
      'expected Continue enabled while only the catalog is loading'
    ).toBeEnabled();
    // Disabled, but not dressed as a compaction in flight: none is running.
    expect(
      screen.getByRole('button', { name: 'Compact and continue' }),
      'expected Compact disabled, with its own label, while the model has not resolved'
    ).toBeDisabled();

    await user.click(continueButton);

    expect(
      screen.getByRole('button', { name: 'Send' }),
      'expected Send enabled for an external runner once the warning is continued'
    ).toBeEnabled();
  });

  it('still holds a MangoStudio turn after continuing past the warning while the catalog loads', async () => {
    const user = userEvent.setup();
    renderChatPage({ isModelResolving: true });

    await user.type(screen.getByRole('textbox'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Continue anyway' }));

    expect(
      screen.getByRole('button', { name: 'Send' }),
      'expected Send disabled for MangoStudio until the model resolves'
    ).toBeDisabled();
  });
});

const AUTOMATIC_ACTIONS = [
  { behavior: 'auto_compact_current_chat', action: 'onCompactCurrentChat' },
  { behavior: 'continue_with_summary_new_chat', action: 'onStartSummarizedChat' },
] as const;

describe('ChatPage with an automatic context action during a reply', () => {
  const usage = (estimatedInputTokens: number) => ({
    estimatedInputTokens,
    contextLimit: 100_000,
    estimatedUsageRatio: estimatedInputTokens / 100_000,
    mode: 'replay' as const,
    severity: 'warning' as const,
  });

  it.each(AUTOMATIC_ACTIONS)(
    '$behavior waits for the reply to end, then runs once',
    async ({ behavior, action }) => {
      transcript = replyRow(true);
      const { props, rerender } = renderChatPage({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
        isGenerating: true,
        isReplyStreamedHere: true,
      });
      const run = props[action];
      // The hub reports usage after every step of the turn.
      const lastStep = { ...props, contextInfo: usage(93_000) };
      rerender(<ChatPage {...lastStep} />);

      const early = (run as ReturnType<typeof jest.fn>).mock.calls.length;
      expect(early, `expected ${action} calls during the reply: 0 | received: ${early}`).toBe(0);

      transcript = replyRow(false);
      rerender(<ChatPage {...lastStep} isGenerating={false} isReplyStreamedHere={false} />);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      rerender(<ChatPage {...lastStep} isGenerating={false} isReplyStreamedHere={false} />);

      expect(run).toHaveBeenCalledTimes(1);
    }
  );

  // Every page open on the chat sees the reply end. If each one acted, two tabs
  // would summarize the chat twice and open two new chats.
  it.each(AUTOMATIC_ACTIONS)(
    '$behavior asks instead of acting on a reply another page started',
    ({ behavior, action }) => {
      transcript = replyRow(true);
      const { props, rerender } = renderChatPage({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
        isGenerating: true,
      });

      transcript = replyRow(false);
      rerender(<ChatPage {...props} isGenerating={false} />);

      const calls = (props[action] as ReturnType<typeof jest.fn>).mock.calls.length;
      expect(calls, `expected ${action} calls on a followed reply: 0 | received: ${calls}`).toBe(0);
      expect(screen.getByRole('button', { name: 'Continue anyway' })).toBeEnabled();
    }
  );

  // Both pages have sent something here before. Only one of them streams this reply.
  it.each(
    AUTOMATIC_ACTIONS.flatMap((automatic) => [
      { ...automatic, seen: 'saw running' },
      { ...automatic, seen: 'only saw finished' },
    ])
  )(
    '$behavior asks when the reply that fills the chat is one another page streamed and this one $seen',
    ({ behavior, action, seen }) => {
      const { props, rerender } = renderAfterWatchedReply({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
        contextInfo: usage(10_000),
      });

      if (seen === 'saw running') {
        transcript = [...replyRow(false), ...replyRow(true, 'reply-2')];
        rerender(<ChatPage {...props} isGenerating />);
      }
      transcript = [...replyRow(false), ...replyRow(false, 'reply-2')];
      rerender(<ChatPage {...props} />);
      rerender(<ChatPage {...props} contextInfo={usage(90_000)} />);

      const calls = (props[action] as ReturnType<typeof jest.fn>).mock.calls.length;
      expect(
        calls,
        `expected ${action} calls on a reply streamed elsewhere: 0 | received: ${calls}`
      ).toBe(0);
      expect(screen.getByRole('button', { name: 'Continue anyway' })).toBeEnabled();
    }
  );

  it.each(AUTOMATIC_ACTIONS)(
    '$behavior acts again on the next reply this page streams',
    async ({ behavior, action }) => {
      const { props, rerender } = renderAfterWatchedReply({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
        contextInfo: usage(10_000),
      });
      transcript = [...replyRow(false), ...replyRow(false, 'reply-2')];
      rerender(<ChatPage {...props} />);

      // The hub's id replaces the page's own while the reply streams.
      transcript = [...transcript, ...replyRow(true, 'optimistic-ai-3')];
      rerender(<ChatPage {...props} isGenerating isReplyStreamedHere />);
      transcript = [...transcript.slice(0, 2), ...replyRow(false, 'reply-3')];
      rerender(<ChatPage {...props} contextInfo={usage(90_000)} />);

      await waitFor(() => expect(props[action]).toHaveBeenCalledTimes(1));
    }
  );

  it.each(AUTOMATIC_ACTIONS)(
    '$behavior asks instead of acting on a chat that was already full when opened',
    async ({ behavior, action }) => {
      const user = userEvent.setup();
      const { props } = renderChatPage({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
      });

      const calls = (props[action] as ReturnType<typeof jest.fn>).mock.calls.length;
      expect(calls, `expected ${action} calls on opening: 0 | received: ${calls}`).toBe(0);
      await user.type(screen.getByRole('textbox'), 'hello');
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      await user.click(screen.getByRole('button', { name: 'Continue anyway' }));
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    }
  );

  it.each(AUTOMATIC_ACTIONS)(
    '$behavior leaves a full chat alone when a reply ends in the chat the user came from',
    ({ behavior, action }) => {
      const auto = { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior };
      transcript = replyRow(true);
      const { props, rerender } = renderChatPage({
        contextSettings: auto,
        isGenerating: true,
        isReplyStreamedHere: true,
      });
      // The turn keeps streaming, and `isGenerating` stays true, after the switch.
      transcript = [];
      rerender(<ChatPage {...props} chatId="chat-2" isReplyStreamedHere={false} />);
      rerender(
        <ChatPage {...props} chatId="chat-2" isGenerating={false} isReplyStreamedHere={false} />
      );

      const calls = (props[action] as ReturnType<typeof jest.fn>).mock.calls.length;
      expect(calls, `expected ${action} calls in the other chat: 0 | received: ${calls}`).toBe(0);
    }
  );

  it('does not take a cached row for a reply it saw end', () => {
    // Left mid-reply and opened again: the cache still says the reply runs.
    transcript = replyRow(true);
    isTranscriptFetching = true;
    const { props, rerender } = renderChatPage({
      contextSettings: {
        ...DEFAULT_CONTEXT_SETTINGS,
        compactionBehavior: 'continue_with_summary_new_chat',
      },
    });
    transcript = replyRow(false);
    isTranscriptFetching = false;
    rerender(<ChatPage {...props} />);

    expect(props.onStartSummarizedChat).not.toHaveBeenCalled();
  });

  it.each(AUTOMATIC_ACTIONS)(
    '$behavior does not summarize a summary that still fills the context',
    ({ behavior, action }) => {
      const { props } = renderAfterWatchedReply({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
        contextInfo: { ...usage(90_000), mode: 'compacted' },
      });

      expect(props[action]).not.toHaveBeenCalled();
    }
  );

  it('offers no summary during a reply, only to continue', () => {
    renderChatPage({ isGenerating: true });

    expect(screen.getByRole('button', { name: 'Compact and continue' })).toBeDisabled();
    expect(screen.getByRole('button', { name: en.chat.context.newChatAction })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Continue anyway' })).toBeEnabled();
  });
});
