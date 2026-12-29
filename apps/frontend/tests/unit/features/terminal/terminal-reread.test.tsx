/**
 * When the terminal lists are read again without any request of this tab's own:
 * a socket that reports its session gone, and a realtime socket that came back.
 */

import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import { ENVIRONMENTS_TOPIC } from '@mangostudio/shared/realtime';
import { TERMINAL_SOCKET_CLOSE_CODES } from '@mangostudio/shared/terminal';
import { Terminal } from '@xterm/xterm';

import { act, render, screen, waitFor } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { FakeRealtimeClient } from '../../../support/mocks/fake-realtime-client';
import { setTestSession } from '../../../support/setup/auth-client-stub';
import { FakeTerminalSocket } from './fake-terminal-socket';

let realtime = new FakeRealtimeClient();

void mock.module('@/lib/realtime/realtime-client', () => ({
  bindRealtimeClientToUser: () => undefined,
  getRealtimeClient: () => realtime,
}));

const { TerminalView } = await import('../../../../src/features/terminal/TerminalView');
const { useTerminalSessionsQuery } =
  await import('../../../../src/features/terminal/services/terminal-service');

const scenario = installFetchScenario();
const LIST = '/api/terminals?environmentId=local';

/** A surface that lists the terminals beside the view, as the rail and `/terminal` do. */
function SessionList() {
  const { data } = useTerminalSessionsQuery('local', null);
  return <p data-testid="session-count">{data?.length}</p>;
}

function Surface({ unlisted = false }: { readonly unlisted?: boolean }) {
  return (
    <>
      <SessionList />
      <TerminalView
        sessionId="term-1"
        unlisted={unlisted}
        createSocket={(url) => new FakeTerminalSocket(url) as unknown as WebSocket}
        resolveUrl={() => 'ws://terminal.test/api/terminal/term-1'}
      />
    </>
  );
}

function listReads(): number {
  return scenario.fetchMock.mock.calls.filter(([input]) =>
    (input instanceof Request ? input.url : String(input)).includes(LIST)
  ).length;
}

/** Long enough for a read that should not happen to have started. */
function settle(): Promise<void> {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
}

async function renderListed() {
  scenario.respondWithJson('GET', LIST, { body: { sessions: [] } });
  const view = render(<Surface />);
  await waitFor(() => expect(screen.getByTestId('session-count')).toHaveTextContent('0'));
  const socket = FakeTerminalSocket.instances[0];
  if (!socket) throw new Error('(terminal socket): expected one socket | received: none');
  act(() => socket.open());
  return { ...view, socket };
}

beforeEach(() => {
  realtime = new FakeRealtimeClient();
  FakeTerminalSocket.instances = [];
  setTestSession({ user: { id: 'user-1' } });
});

describe('terminal lists after a socket close', () => {
  for (const reason of ['NOT_FOUND', 'GONE'] as const) {
    it(`are read once more when the socket closes with ${reason}`, async () => {
      const { socket } = await renderListed();

      act(() => socket.drop(TERMINAL_SOCKET_CLOSE_CODES[reason]));

      await waitFor(() => expect(listReads()).toBe(2));
      await settle();
      expect(listReads(), 'list reads after one final close').toBe(2);
    });
  }

  it('are left to `onExit` when GONE follows an exit frame', async () => {
    const { socket } = await renderListed();

    act(() => socket.emitServerMessage({ type: 'exit', exit: { exitCode: 0, signal: null } }));
    act(() => socket.drop(TERMINAL_SOCKET_CLOSE_CODES.GONE));

    await settle();
    expect(listReads(), 'list reads from the view after an exit frame').toBe(1);
  });

  it('stop offering a takeover, and say why, once the session is no longer listed', async () => {
    const writes: string[] = [];
    const writeln = spyOn(Terminal.prototype, 'writeln').mockImplementation((data) => {
      writes.push(String(data));
    });
    try {
      const { socket, rerender } = await renderListed();
      act(() => socket.drop(TERMINAL_SOCKET_CLOSE_CODES.REPLACED));
      expect(screen.getByRole('button', { name: 'Bring it here' })).toBeVisible();
      await settle();
      expect(listReads(), 'list reads while another window holds the session').toBe(1);

      rerender(<Surface unlisted />);

      expect(screen.queryByRole('button', { name: 'Bring it here' })).not.toBeInTheDocument();
      expect(writes.join('\n')).toContain('This terminal session no longer exists.');
    } finally {
      writeln.mockRestore();
    }
  });
});

describe('terminal lists after the realtime socket comes back', () => {
  it('are read again, as after a hub restart', async () => {
    await renderListed();

    await act(() => realtime.acknowledge(ENVIRONMENTS_TOPIC, Date.now() + 1_000));

    await waitFor(() => expect(listReads()).toBe(2));
  });

  it('are read again when a runtime connects or drops', async () => {
    await renderListed();

    await act(() => realtime.invalidate({ type: 'invalidate', topic: ENVIRONMENTS_TOPIC }));

    await waitFor(() => expect(listReads()).toBe(2));
  });
});
