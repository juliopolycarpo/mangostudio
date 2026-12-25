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

void mock.module('../../../src/features/chat/queries', () => ({
  ...actualQueries,
  useMessagesQuery: () => ({
    data: { pages: [{ messages: transcript, contextInfo: null }] },
    status: 'success',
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
const { render } = await import('../../support/harness/render');

beforeEach(() => {
  transcript = [];
  setTestSession({ user: { id: 'user-1', name: 'Taylor Tester' } });
});

function renderChatPage(overrides: Partial<React.ComponentProps<typeof ChatPage>> = {}) {
  const props: React.ComponentProps<typeof ChatPage> = {
    chatId: 'chat-1',
    onSubmit: jest.fn(),
    disabled: false,
    isGenerating: false,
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
    const { props, rerender } = renderChatPage({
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

  it('holds an automatic compaction until the model resolves, then runs it', async () => {
    const auto = {
      ...DEFAULT_CONTEXT_SETTINGS,
      compactionBehavior: 'auto_compact_current_chat' as const,
    };
    const { props, rerender } = renderChatPage({ contextSettings: auto, isModelResolving: true });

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
    const { props, rerender } = renderChatPage({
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
      const { props, rerender } = renderChatPage({
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, compactionBehavior: behavior },
        isGenerating: true,
      });
      const run = props[action];
      // The hub reports usage after every step of the turn.
      const lastStep = { ...props, contextInfo: usage(93_000) };
      rerender(<ChatPage {...lastStep} />);

      const early = (run as ReturnType<typeof jest.fn>).mock.calls.length;
      expect(early, `expected ${action} calls during the reply: 0 | received: ${early}`).toBe(0);

      rerender(<ChatPage {...lastStep} isGenerating={false} />);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      rerender(<ChatPage {...lastStep} isGenerating={false} />);

      expect(run).toHaveBeenCalledTimes(1);
    }
  );

  it('waits for a reply that another tab is running', async () => {
    transcript = [
      {
        id: 'reply-1',
        chatId: 'chat-1',
        role: 'ai',
        text: 'Working',
        timestamp: 1,
        isGenerating: true,
        interactionMode: 'agent',
      },
    ];
    const { props, rerender } = renderChatPage({
      contextSettings: {
        ...DEFAULT_CONTEXT_SETTINGS,
        compactionBehavior: 'auto_compact_current_chat',
      },
    });
    expect(props.onCompactCurrentChat).not.toHaveBeenCalled();

    transcript = transcript.map((message) => ({ ...message, isGenerating: false }));
    rerender(<ChatPage {...props} />);

    await waitFor(() => expect(props.onCompactCurrentChat).toHaveBeenCalledTimes(1));
  });

  it.each(AUTOMATIC_ACTIONS)(
    '$behavior does not summarize a summary that still fills the context',
    ({ behavior, action }) => {
      const { props } = renderChatPage({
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
