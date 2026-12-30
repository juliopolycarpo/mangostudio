/**
 * The first-paint chat route reads no `settings` or `onboarding` key.
 *
 * Neither namespace is in the entry chunk, so anything the chat route renders
 * must come from the eager dictionary. This renders the chat surface (the page,
 * the sidebar, the header and its account menu) over dictionaries without them:
 * a read of one of their keys throws on `undefined` and fails the test.
 */

import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import type { Chat } from '@mangostudio/shared/chat';
import { en, ptBR } from '@mangostudio/shared/i18n';
import { messages as eagerEnglish } from '@mangostudio/shared/i18n/en';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { setTestSession } from '../../support/setup/auth-client-stub';

const actualQueries = await import('../../../src/features/chat/queries');
const actualRouter = await import('@tanstack/react-router');

void mock.module('../../../src/features/chat/queries', () => ({
  ...actualQueries,
  useMessagesQuery: () => ({
    data: { pages: [{ messages: [], contextInfo: null }] },
    status: 'success',
  }),
}));

void mock.module('@tanstack/react-router', () => ({
  ...actualRouter,
  useNavigate: () => jest.fn(),
}));

// Stubs for the surfaces that need a router or the rail's own data; this file is about
// strings, not about what those panels show.
void mock.module('../../../src/features/workspace/rail/WorkspaceRail', () => ({
  WorkspaceRail: () => <div data-testid="workspace-rail" />,
}));
void mock.module('../../../src/features/chat/components/PinnedTodoPanel', () => ({
  PinnedTodoPanel: () => <div data-testid="pinned-todos" />,
}));
void mock.module('../../../src/features/home/WorkspaceHub', () => ({
  WorkspaceHub: () => <div data-testid="workspace-hub" />,
}));

const { ChatPage } = await import('../../../src/features/chat/ChatPage');
const { Header } = await import('../../../src/components/layout/Header');
const { Sidebar } = await import('../../../src/features/sidebar/components/Sidebar');
const { I18nProvider } = await import('../../../src/hooks/use-i18n');
const { DEFAULT_CONTEXT_SETTINGS } = await import('../../../src/hooks/use-global-settings');
const { createLocaleDictionaryStore } = await import('../../../src/lib/locale-dictionaries');
const { render } = await import('../../support/harness/render');

/** English as the entry chunk ships it, and Portuguese cut down to the same namespaces. */
function createFirstPaintStore() {
  const { settings: _settings, onboarding: _onboarding, ...portugueseCore } = ptBR;
  return createLocaleDictionaryStore({
    eager: { locale: 'en', messages: eagerEnglish },
    loaders: { 'pt-BR': () => Promise.resolve({ ...portugueseCore } as typeof ptBR) },
    onLoadError: () => undefined,
  });
}

const CHAT = {
  id: 'chat-1',
  title: 'First paint',
  updatedAt: Date.now(),
  runner: { kind: 'mangostudio', agentId: 'default' },
  workdir: null,
} as unknown as Chat;

function ChatSurface() {
  return (
    <>
      <Header
        currentPage="chat"
        onNewChat={jest.fn()}
        onNavigateToSettings={jest.fn()}
        onOpenCommandPalette={jest.fn()}
      />
      <Sidebar
        width={256}
        onResize={() => {}}
        onResizeEnd={() => {}}
        currentPage="chat"
        onNavigate={jest.fn()}
        chats={[CHAT]}
        currentChatId="chat-1"
        onSelectChat={jest.fn()}
        onUpdateChatTitle={jest.fn()}
        onDeleteChat={jest.fn()}
        onNewChat={jest.fn()}
      />
      <ChatPage
        chatId="chat-1"
        onSubmit={jest.fn()}
        disabled={false}
        isGenerating={false}
        isReplyStreamedHere={false}
        onStop={jest.fn()}
        thinking={null}
        contextInfo={null}
        fallbackNotice={null}
        seedContextInfo={jest.fn()}
        contextSettings={DEFAULT_CONTEXT_SETTINGS}
        isContextActionPending={false}
        onCompactCurrentChat={jest.fn().mockResolvedValue(undefined)}
        onStartSummarizedChat={jest.fn().mockResolvedValue(undefined)}
        onResumeInterruptedTurn={jest.fn().mockResolvedValue(undefined)}
        onDismissInterruptedTurn={jest.fn().mockResolvedValue(undefined)}
        imageToolIntent={false}
        onImageToolIntentChange={jest.fn()}
        workspaceSettings={DEFAULT_WORKSPACE_SETTINGS}
      />
    </>
  );
}

beforeEach(() => {
  setTestSession({ user: { id: 'user-1', name: 'Taylor Tester' } });
  window.localStorage.setItem('mangostudio:locale', 'en');
});

describe('the first-paint chat route without the settings and onboarding strings', () => {
  it('renders in English and shows the Settings entry points', async () => {
    const store = createFirstPaintStore();

    render(
      <I18nProvider dictionaries={store}>
        <ChatSurface />
      </I18nProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('account-menu-trigger'));

    // The sidebar button and the account menu item both come from `common.settings`.
    expect(screen.getAllByRole('button', { name: en.common.settings }).length).toBeGreaterThan(0);
    expect(screen.getByRole('menuitem', { name: en.common.settings })).toBeInTheDocument();
    expect(screen.getByTestId('composer')).toBeInTheDocument();
  });

  it('renders in Portuguese', async () => {
    window.localStorage.setItem('mangostudio:locale', 'pt-BR');
    const store = createFirstPaintStore();
    await store.load('pt-BR');

    render(
      <I18nProvider dictionaries={store}>
        <ChatSurface />
      </I18nProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId('account-menu-trigger'));

    expect(screen.getByRole('menuitem', { name: ptBR.common.settings })).toBeInTheDocument();
  });
});
