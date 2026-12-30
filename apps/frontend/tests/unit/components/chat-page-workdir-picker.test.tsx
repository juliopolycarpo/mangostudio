import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import { en } from '@mangostudio/shared/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';

import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { setTestSession } from '../../support/setup/auth-client-stub';

const actualQueries = await import('../../../src/features/chat/queries');

void mock.module('../../../src/features/chat/queries', () => ({
  ...actualQueries,
  useMessagesQuery: () => ({
    data: { pages: [{ messages: [], contextInfo: null }] },
    status: 'success',
  }),
}));

// This file is about when the folder picker's chunk is fetched, not about what
// the rail, the todo panel or the empty-state hub draw, so those are stubbed
// the way `chat-page-context-warning.test.tsx` stubs them.
void mock.module('../../../src/features/workspace/rail/WorkspaceRail', () => ({
  WorkspaceRail: () => <div data-testid="workspace-rail" />,
}));
void mock.module('../../../src/features/chat/components/PinnedTodoPanel', () => ({
  PinnedTodoPanel: () => <div data-testid="pinned-todos" />,
}));
void mock.module('../../../src/features/home/WorkspaceHub', () => ({
  WorkspaceHub: () => <div data-testid="workspace-hub" />,
}));

// After the mocks, never before: a static import is evaluated first and would
// bind ChatPage to the real queries and rail components.
const { ChatPage } = await import('../../../src/features/chat/ChatPage');
const { lazyWorkdirPickerDialog } =
  await import('../../../src/features/workspace/LazyWorkdirPickerDialog');
const { DEFAULT_CONTEXT_SETTINGS } = await import('../../../src/hooks/use-global-settings');
const { act, render } = await import('../../support/harness/render');

const FS_LISTING = {
  path: '/srv/projects',
  parent: '/srv',
  entries: [],
  home: '/home/mango',
  roots: ['/'],
  separator: '/',
};

function chatPageProps(
  overrides: Partial<React.ComponentProps<typeof ChatPage>> = {}
): React.ComponentProps<typeof ChatPage> {
  return {
    chatId: 'chat-1',
    onSubmit: jest.fn(),
    disabled: false,
    isGenerating: false,
    isReplyStreamedHere: false,
    onStop: jest.fn(),
    thinking: null,
    contextInfo: null,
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
    workspaceSettings: DEFAULT_WORKSPACE_SETTINGS,
    onCloseWorkdirPicker: jest.fn(),
    onSelectWorkdir: jest.fn(),
    ...overrides,
  };
}

function renderChatPage(overrides: Partial<React.ComponentProps<typeof ChatPage>> = {}) {
  return render(<ChatPage {...chatPageProps(overrides)} />);
}

describe('ChatPage folder picker', () => {
  const fetchScenario = installFetchScenario();

  beforeEach(() => {
    window.localStorage.setItem('mangostudio:locale', 'en');
    setTestSession({ user: { id: 'user-1', name: 'Taylor Tester' } });
    fetchScenario.respondWithJson('GET', '/api/workspace/fs?chatId=chat-1', { body: FS_LISTING });
    fetchScenario.respondWithJson('GET', '/api/workspace/fs?path=%2Fsrv%2Fprojects&chatId=chat-1', {
      body: FS_LISTING,
    });
  });

  afterEach(() => {
    window.localStorage.clear();
    jest.restoreAllMocks();
  });

  it('draws no picker while it is closed', () => {
    renderChatPage({ isWorkdirPickerOpen: false });

    expect(
      screen.queryByRole('dialog'),
      'expected no dialog while isWorkdirPickerOpen is false | received a dialog'
    ).toBeNull();
  });

  it('draws the picker once its chunk arrives, when it is open', async () => {
    // Rendered and settled inside `act`: the chunk arrives and the dialog's
    // directory listing resolves after the synchronous render, and updates
    // outside `act` print a warning on a green test. The chunk is awaited by
    // name: when this case runs first, evaluating it can outlast the 50 ms.
    await act(async () => {
      renderChatPage({ isWorkdirPickerOpen: true, workdir: '/srv/projects' });
      await import('../../../src/features/workspace/WorkdirPickerDialog');
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(
      screen.getByRole('dialog'),
      'expected the folder picker dialog to appear after the lazy chunk loads'
    ).toBeDefined();
  });

  it.each([
    ['local', ['/srv/projects'], true],
    ['ubuntu-box', [null], false],
  ])(
    'opens for a chat on %s at the folders of that machine',
    async (environmentId, listedPaths, offersLocalFolders) => {
      await act(async () => {
        renderChatPage({
          isWorkdirPickerOpen: true,
          environmentId,
          workdir: null,
          workspaceSettings: {
            ...DEFAULT_WORKSPACE_SETTINGS,
            defaultWorkdir: '/srv/projects',
            recentWorkdirs: ['/srv/local-recent'],
          },
        });
        await import('../../../src/features/workspace/WorkdirPickerDialog');
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      const requestedPaths = fetchScenario.fetchMock.mock.calls
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The mock records the request target using JavaScript string conversion.
        .map(([input]) => new URL(String(input), 'http://localhost'))
        .filter((url) => url.pathname === '/api/workspace/fs')
        .map((url) => url.searchParams.get('path'));
      expect(requestedPaths, `(${environmentId}): folders the picker listed first`).toEqual(
        listedPaths
      );
      expect(
        {
          recent: screen.queryByText('local-recent') !== null,
          useDefault: screen.queryByRole('button', { name: en.workspace.useDefault }) !== null,
        },
        `(${environmentId}): Local folders the picker offers`
      ).toEqual({ recent: offersLocalFolders, useDefault: offersLocalFolders });
    }
  );

  it('lists the folders of the new machine after the chat moves to another one', async () => {
    const machineListing = (folder: string) => ({
      body: { ...FS_LISTING, entries: [{ name: folder, path: `/srv/${folder}`, hidden: false }] },
    });
    const expectListedFolder = (environmentId: string, folder: string) =>
      waitFor(() => {
        const listed = ['local-project', 'box-project'].filter((name) => screen.queryByText(name));
        expect(
          listed,
          `(${environmentId}): expected folders: ${folder} | received: ${listed.join(', ')}`
        ).toEqual([folder]);
      });

    fetchScenario.respondWithJson(
      'GET',
      '/api/workspace/fs?chatId=chat-1',
      machineListing('local-project')
    );
    // Reopening the picker inside the app's stale time answers from the cache.
    const appQueryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: false } },
    });
    const chatOn = (environmentId: string, isWorkdirPickerOpen: boolean) => (
      <QueryClientProvider client={appQueryClient}>
        <ChatPage {...chatPageProps({ workdir: null, environmentId, isWorkdirPickerOpen })} />
      </QueryClientProvider>
    );
    const page = render(chatOn('local', true));
    await expectListedFolder('local', 'local-project');
    page.rerender(chatOn('local', false));

    // Same chat and same request: only the machine behind the chat changed.
    fetchScenario.respondWithJson(
      'GET',
      '/api/workspace/fs?chatId=chat-1',
      machineListing('box-project')
    );
    page.rerender(chatOn('ubuntu-box', true));

    await expectListedFolder('ubuntu-box', 'box-project');
  });

  it('asks for the picker chunk at once for a chat with no folder, which opens it on its own', () => {
    const preload = spyOn(lazyWorkdirPickerDialog, 'preload');

    renderChatPage({ workdir: null });

    expect(
      preload.mock.calls.length,
      'expected one immediate preload for a chat with no folder'
    ).toBe(1);
  });

  it('leaves the picker chunk to the idle warm-up for a chat that already has a folder', () => {
    const preload = spyOn(lazyWorkdirPickerDialog, 'preload');

    renderChatPage({ workdir: '/srv/projects' });

    // The idle callback is scheduled, not run, inside this synchronous render.
    expect(
      preload.mock.calls.length,
      'expected no immediate preload for a chat with a folder | received a synchronous call'
    ).toBe(0);
  });
});
