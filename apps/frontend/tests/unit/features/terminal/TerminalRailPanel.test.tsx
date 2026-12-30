import { describe, expect, it, mock } from 'bun:test';

import type { TerminalSession } from '@mangostudio/shared/terminal';
import userEvent from '@testing-library/user-event';

import { render, screen, waitFor, within } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

// Stubbed so the panel test never needs a real WebSocket or an xterm mount —
// the socket protocol has its own coverage in `use-terminal-socket.test.ts`
// and the xterm mount has its own in `TerminalView.test.tsx`.
function TerminalViewStub({ sessionId, takesFocus }: { sessionId: string; takesFocus?: boolean }) {
  return (
    <div data-testid="terminal-view-stub" data-takes-focus={String(takesFocus)}>
      {sessionId}
    </div>
  );
}

void mock.module('../../../../src/features/terminal/TerminalView', () => ({
  TerminalView: TerminalViewStub,
}));

// Below the mock, never as a static import: a static import is evaluated
// before the mock is installed and would bind the real `TerminalView`.
const { TerminalRailPanel } = await import('../../../../src/features/terminal/TerminalRailPanel');
const { requestNewTerminalSession } =
  await import('../../../../src/features/terminal/terminal-panel-request');

const ENVIRONMENT_ID = 'env-1';
const CHAT_ID = 'chat-1';

function session(overrides: Partial<TerminalSession> = {}): TerminalSession {
  return {
    id: 'term-1',
    environmentId: ENVIRONMENT_ID,
    chatId: CHAT_ID,
    title: 'Terminal 1',
    shell: 'bash',
    cwd: null,
    cols: 80,
    rows: 24,
    status: 'running',
    attached: false,
    createdAt: 1,
    lastActivityAt: 1,
    ...overrides,
  };
}

describe('TerminalRailPanel', () => {
  const fetchScenario = installFetchScenario();

  function mockAvailable(): void {
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
      {
        body: {
          environmentId: ENVIRONMENT_ID,
          available: true,
          shells: ['bash'],
          openSessions: 1,
          maxSessions: 4,
        },
      }
    );
  }

  it('renders a session tab from a fixture and shows its live view', async () => {
    mockAvailable();
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [session()] } }
    );

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    expect(await screen.findByTestId('terminal-tab-term-1')).toHaveTextContent('Terminal 1');
    expect(await screen.findByTestId('terminal-view-stub')).toHaveTextContent('term-1');
  });

  it('renders the unavailable reason as its i18n line', async () => {
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
      {
        body: {
          environmentId: ENVIRONMENT_ID,
          available: false,
          reason: 'disabled',
          shells: [],
          openSessions: 0,
          maxSessions: 0,
        },
      }
    );

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    expect(await screen.findByText('Terminal is unavailable')).toBeVisible();
    expect(await screen.findByText('Terminals are turned off on this hub.')).toBeVisible();
  });

  it('links to /terminal at the per-user cap when this chat has no session to close', async () => {
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
      {
        body: {
          environmentId: ENVIRONMENT_ID,
          available: false,
          reason: 'limit',
          shells: [],
          openSessions: 4,
          maxSessions: 4,
        },
      }
    );
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [] } }
    );

    await renderWithRouter(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    // A limit is not an outage, and the sessions filling it live in other
    // chats: the notice names the limit and links to where they can be closed.
    expect(await screen.findByText('Terminal limit reached')).toBeVisible();
    expect(screen.queryByText('Terminal is unavailable')).not.toBeInTheDocument();
    expect(
      screen.getByText('You already have the maximum number of open terminals.')
    ).toBeVisible();
    const link = screen.getByRole('link', { name: 'Manage terminals' });
    expect(link).toHaveAttribute('href', `/terminal?environmentId=${ENVIRONMENT_ID}`);
  });

  it('offers no link for a refusal the terminal list cannot fix', async () => {
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
      {
        body: {
          environmentId: ENVIRONMENT_ID,
          available: false,
          reason: 'disabled',
          shells: [],
          openSessions: 0,
          maxSessions: 0,
        },
      }
    );

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    expect(await screen.findByText('Terminals are turned off on this hub.')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('keeps the open sessions reachable at the per-user cap, refusing only a new one', async () => {
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
      {
        body: {
          environmentId: ENVIRONMENT_ID,
          available: false,
          reason: 'limit',
          shells: [],
          openSessions: 1,
          maxSessions: 1,
        },
      }
    );
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [session()] } }
    );

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    // The sessions filling the cap are the only place to close one; hiding the
    // strip behind the unavailable line leaves no way out of it.
    expect(await screen.findByTestId('terminal-tab-term-1')).toHaveTextContent('Terminal 1');
    expect(await screen.findByTestId('terminal-view-stub')).toHaveTextContent('term-1');
    expect(screen.getByRole('button', { name: 'New terminal' })).toBeDisabled();
  });

  it('offers a new-session button when available but empty', async () => {
    mockAvailable();
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [] } }
    );

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    expect(await screen.findByText('No terminal is open for this chat')).toBeVisible();
    expect(screen.getByRole('button', { name: 'New terminal' })).toBeVisible();
  });

  function mockEmptyList(): void {
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [] } }
    );
  }

  function postCount(): number {
    return fetchScenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length;
  }

  it('gives the keyboard to a session it just opened, not to one it shows again', async () => {
    const user = userEvent.setup();
    const first = session();
    const second = session({ id: 'term-2', title: 'Terminal 2' });
    const listOf = (sessions: TerminalSession[]) =>
      fetchScenario.respondWithJson(
        'GET',
        `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
        { body: { sessions } }
      );
    const expectShown = (id: string, takesFocus: boolean) =>
      waitFor(() => {
        const view = screen.getByTestId('terminal-view-stub');
        expect({ id: view.textContent, takesFocus: view.dataset.takesFocus }).toEqual({
          id,
          takesFocus: String(takesFocus),
        });
      });
    mockAvailable();
    listOf([first]);
    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    await expectShown('term-1', false);

    listOf([first, second]);
    fetchScenario.respondWithJson('POST', '/api/terminals', {
      status: 201,
      body: { session: second },
    });
    await user.click(screen.getByRole('button', { name: 'New terminal' }));
    await expectShown('term-2', true);

    const selectTab = (id: string) =>
      user.click(within(screen.getByTestId(`terminal-tab-${id}`)).getByRole('tab'));
    await selectTab('term-1');
    await expectShown('term-1', false);
    await selectTab('term-2');
    await expectShown('term-2', false);
  });

  it('comes back to the tab that was open, and to the first once that one is closed', async () => {
    const user = userEvent.setup();
    const first = session();
    const second = session({ id: 'term-2', title: 'Terminal 2' });
    const listOf = (sessions: TerminalSession[]) =>
      fetchScenario.respondWithJson(
        'GET',
        `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
        { body: { sessions } }
      );
    const shown = async () => (await screen.findByTestId('terminal-view-stub')).textContent;
    const openPanel = () =>
      render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    mockAvailable();
    listOf([first, second]);

    const { unmount } = openPanel();
    const tab = await screen.findByTestId('terminal-tab-term-2');
    await user.click(within(tab).getByRole('tab'));
    unmount();

    const again = openPanel();
    expect(await shown()).toBe('term-2');
    again.unmount();

    listOf([first]);
    openPanel();
    expect(await shown()).toBe('term-1');
  });

  it('shows the refusal reason of a rejected open and returns the button to idle', async () => {
    const user = userEvent.setup();
    mockAvailable();
    mockEmptyList();
    fetchScenario.respondWithJson('POST', '/api/terminals', {
      status: 409,
      body: {
        error: 'The environment has no live runtime connection.',
        code: 'UNSUPPORTED',
        details: { reason: 'disconnected' },
      },
    });

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    await screen.findByText('No terminal is open for this chat');
    await user.click(screen.getByRole('button', { name: 'New terminal' }));

    expect(await screen.findByText('The environment is not connected.')).toBeVisible();
    const button = screen.getByRole('button', { name: 'New terminal' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await waitFor(() => expect(postCount()).toBe(2));
  });

  it('shows the generic open failure when the request never reaches the hub', async () => {
    const user = userEvent.setup();
    mockAvailable();
    mockEmptyList();
    fetchScenario.failWithNetworkError('POST', '/api/terminals');

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    await screen.findByText('No terminal is open for this chat');
    await user.click(screen.getByRole('button', { name: 'New terminal' }));

    expect(await screen.findByText('Could not open a terminal. Try again.')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'New terminal' })).toBeEnabled());
  });

  it('holds a palette new-session request until the chat’s environment is known', async () => {
    mockAvailable();
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [] } }
    );
    fetchScenario.respondWithJson('POST', '/api/terminals', {
      status: 201,
      body: { session: session() },
    });

    // The palette opens the rail and fires in the same tick, so the panel's
    // first mount is the one that has not resolved the machine yet. A listener
    // that subscribes here consumes the latch and then drops it on its own
    // `!environmentId` guard.
    const { rerender } = render(<TerminalRailPanel chatId={CHAT_ID} environmentId={null} />);
    requestNewTerminalSession();

    rerender(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);

    await waitFor(() =>
      expect(fetchScenario.fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(
        true
      )
    );
  });

  it('confirms before closing a session, then sends the delete', async () => {
    const user = userEvent.setup();
    mockAvailable();
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [session()] } }
    );
    fetchScenario.respondWithJson('DELETE', '/api/terminals/term-1', { status: 204 });

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    await screen.findByTestId('terminal-tab-term-1');

    await user.click(screen.getByRole('button', { name: 'Close terminal' }));
    const dialog = await screen.findByRole('dialog', { name: 'Close this terminal?' });
    expect(dialog).toBeVisible();

    // Re-registered as empty: the close mutation invalidates the list, and the
    // refetch behind that invalidation is what the dialog closing waits on.
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [] } }
    );
    // Scoped to the dialog: the tab strip's own close icon shares this label.
    await user.click(within(dialog).getByRole('button', { name: 'Close terminal' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Close this terminal?' })).not.toBeInTheDocument()
    );
    expect(fetchScenario.fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(
      true
    );
  });

  it('says a rename was refused', async () => {
    const user = userEvent.setup();
    mockAvailable();
    fetchScenario.respondWithJson(
      'GET',
      `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
      { body: { sessions: [session()] } }
    );
    fetchScenario.respondWithJson('PATCH', '/api/terminals/term-1', {
      status: 500,
      body: { error: 'Internal error', code: 'INTERNAL' },
    });

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    await user.click(await screen.findByRole('button', { name: 'Rename terminal' }));
    await user.type(screen.getByLabelText('Terminal name'), ' two{Enter}');

    expect(await screen.findByText('Could not rename the terminal. Try again.')).toBeVisible();
  });

  it('offers a retry when the list cannot be read', async () => {
    const user = userEvent.setup();
    const listUrl = `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`;
    mockAvailable();
    fetchScenario.respondWithJson('GET', listUrl, {
      status: 500,
      body: { error: 'Internal error', code: 'INTERNAL' },
    });

    render(<TerminalRailPanel chatId={CHAT_ID} environmentId={ENVIRONMENT_ID} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the terminals.');

    fetchScenario.respondWithJson('GET', listUrl, { body: { sessions: [session()] } });
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('terminal-tab-term-1')).toHaveTextContent('Terminal 1');
  });
});
