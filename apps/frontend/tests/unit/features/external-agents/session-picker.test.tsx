/**
 * The picker against the two listings that actually exist.
 *
 * The interesting cases are all differences between vendors: Codex supplies a
 * title or a preview, Cursor supplies neither and must not be rendered as if
 * data were missing, and Claude has no listing at all and must say why rather
 * than showing an empty group.
 */

import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type {
  ExternalAgentDescriptor,
  ExternalNativeSession,
} from '@mangostudio/shared/external-agents';
import { NO_EXTERNAL_AGENT_CAPABILITIES } from '@mangostudio/shared/external-agents';
import { en } from '@mangostudio/shared/i18n';

import { ApiError } from '../../../../src/lib/utils';
import { externalAgentDescriptor } from '../../../support/fixtures/external-agent-descriptor';
import {
  act,
  fireEvent,
  flushAsyncRender,
  render,
  screen,
  waitFor,
} from '../../../support/harness/render';

const listSessions = jest.fn();

void mock.module('@/services/external-agent-service', () => ({
  listExternalNativeSessions: (query: unknown) => listSessions(query),
}));

// Below the mock, never as a static import: those are evaluated first and the
// component would bind the real service.
const { ExternalSessionPicker } =
  await import('../../../../src/features/external-agents/ExternalSessionPicker');

function descriptor(
  targetId: ExternalAgentDescriptor['targetId'],
  sessionListing: boolean
): ExternalAgentDescriptor {
  return externalAgentDescriptor({
    targetId,
    capabilities: { ...NO_EXTERNAL_AGENT_CAPABILITIES, sessionListing },
  });
}

function session(overrides: Partial<ExternalNativeSession> = {}): ExternalNativeSession {
  return {
    targetId: 'codex',
    nativeSessionId: 'thread-1',
    workspacePath: '/work/repo',
    updatedAtMs: Date.now() - 3 * 60_000,
    ...overrides,
  };
}

function renderPicker(overrides: Partial<React.ComponentProps<typeof ExternalSessionPicker>> = {}) {
  const props = {
    environmentId: 'local',
    environmentName: 'this laptop',
    workspacePath: '/work/repo',
    agents: [descriptor('codex', true), descriptor('cursor', true), descriptor('claude', false)],
    onAdopt: jest.fn(),
    onClose: jest.fn(),
    ...overrides,
  };
  return { ...render(<ExternalSessionPicker {...props} />), props };
}

beforeEach(() => {
  listSessions.mockReset();
  listSessions.mockResolvedValue({ environmentId: 'local', sessions: [] });
});

describe('external session picker', () => {
  it('filters to the chat’s own folder by default', async () => {
    renderPicker();

    await waitFor(() => expect(listSessions).toHaveBeenCalled());
    for (const call of listSessions.mock.calls) {
      expect(call[0]).toMatchObject({ workspacePath: '/work/repo' });
    }
  });

  it('shows a Codex row by its title and a Cursor row by folder and age alone', async () => {
    listSessions.mockImplementation((query: { targetId: string }) =>
      Promise.resolve({
        environmentId: 'local',
        sessions:
          query.targetId === 'codex'
            ? [session({ title: 'Fix the flaky test' })]
            : query.targetId === 'cursor'
              ? [session({ targetId: 'cursor', nativeSessionId: 'acp-1' })]
              : [],
      })
    );

    renderPicker();

    expect(await screen.findByText('Fix the flaky test')).toBeInTheDocument();
    // Two rows, both carrying the folder — and no placeholder title on the
    // Cursor one, because the vendor has no title to be missing.
    await waitFor(() => expect(screen.getAllByText('/work/repo')).toHaveLength(2));
    expect(screen.queryByText(/untitled session/i)).not.toBeInTheDocument();
  });

  it('says an agent is not installed rather than that it publishes no list', async () => {
    renderPicker({
      agents: [
        externalAgentDescriptor({ targetId: 'codex', installed: false, authState: 'unknown' }),
      ],
    });

    expect(
      await screen.findByText(en.externalAgents.unavailable['not-installed'])
    ).toBeInTheDocument();
    expect(screen.queryByText(en.externalAgents.sessions.unsupported)).not.toBeInTheDocument();
  });

  it('falls back to the preview when Codex reports no thread name', async () => {
    listSessions.mockImplementation((query: { targetId: string }) =>
      Promise.resolve({
        environmentId: 'local',
        sessions:
          query.targetId === 'codex'
            ? [session({ preview: 'add a migration for the lease table' })]
            : [],
      })
    );

    renderPicker();

    expect(await screen.findByText('add a migration for the lease table')).toBeInTheDocument();
  });

  describe('when an agent lists one folder at a time', () => {
    beforeEach(() => {
      listSessions.mockImplementation((query: { targetId: string; workspacePath?: string }) =>
        query.targetId === 'cursor' && !query.workspacePath
          ? Promise.reject(
              new ApiError({
                error: 'This agent lists its sessions one folder at a time.',
                code: 'EXTERNAL_SESSIONS_NEED_WORKSPACE',
              })
            )
          : Promise.resolve({ environmentId: 'local', sessions: [] })
      );
    });

    it('asks for a folder instead of saying the machine has no sessions', async () => {
      renderPicker({ workspacePath: undefined });

      expect(await screen.findByText(/Choose a folder for this chat/)).toBeInTheDocument();
      // Codex did answer for the whole machine, so its empty claim stands alone.
      expect(await screen.findAllByText('No sessions found on this machine.')).toHaveLength(1);
      expect(
        screen.queryByText('Could not load sessions from this machine.')
      ).not.toBeInTheDocument();
    });

    it('points at the folder filter when the chat has a folder but the filter is off', async () => {
      renderPicker();
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Only this folder' }));

      expect(await screen.findByText(/Turn on "Only this folder"/)).toBeInTheDocument();
      expect(screen.queryByText(/Choose a folder for this chat/)).not.toBeInTheDocument();
    });
  });

  it('ignores an answer to a filter that is no longer set', async () => {
    const filtered = Promise.withResolvers<unknown>();
    listSessions.mockImplementation((query: { workspacePath?: string }) =>
      query.workspacePath
        ? filtered.promise
        : Promise.resolve({
            environmentId: 'local',
            sessions: [session({ nativeSessionId: 'thread-any', title: 'From any folder' })],
          })
    );
    renderPicker({ agents: [descriptor('codex', true)] });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Only this folder' }));
    expect(await screen.findByText('From any folder')).toBeInTheDocument();

    await act(async () => {
      filtered.resolve({
        environmentId: 'local',
        sessions: [session({ title: 'From this folder' })],
      });
      await filtered.promise;
    });
    await flushAsyncRender();

    expect(screen.getByText('From any folder')).toBeInTheDocument();
    expect(screen.queryByText('From this folder')).not.toBeInTheDocument();
  });

  it('keeps the loaded rows when the next page fails, and can ask for it again', async () => {
    let failNextPage = true;
    listSessions.mockImplementation((query: { cursor?: string }) => {
      if (!query.cursor) {
        return Promise.resolve({
          environmentId: 'local',
          sessions: [session({ title: 'First page' })],
          nextCursor: 'page-2',
        });
      }
      if (failNextPage) return Promise.reject(new Error('injected page failure'));
      return Promise.resolve({
        environmentId: 'local',
        sessions: [session({ nativeSessionId: 'thread-2', title: 'Second page' })],
      });
    });
    renderPicker({ agents: [descriptor('codex', true)] });

    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));

    expect(
      await screen.findByText('Could not load sessions from this machine.')
    ).toBeInTheDocument();
    expect(screen.getByText('First page')).toBeInTheDocument();

    failNextPage = false;
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));

    expect(await screen.findByText('Second page')).toBeInTheDocument();
    expect(screen.getByText('First page')).toBeInTheDocument();
    expect(screen.queryByText('Could not load sessions from this machine.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('lists again when the container bumps the reload token', async () => {
    const { rerender, props } = renderPicker({ agents: [descriptor('codex', true)] });
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1));

    rerender(<ExternalSessionPicker {...props} reloadToken={1} />);

    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
  });

  it('explains why Claude has no picker instead of listing it as empty', async () => {
    renderPicker();

    expect(await screen.findByText(/internal format/i)).toBeInTheDocument();
    // And it was never asked: the capability flag is the whole gate.
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    expect(listSessions.mock.calls.every((call) => call[0].targetId !== 'claude')).toBe(true);
  });
});
