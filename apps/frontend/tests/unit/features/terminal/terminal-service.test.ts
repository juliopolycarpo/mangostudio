/**
 * Terminal HTTP service: query hooks, mutation hooks, and the `ApiError` path.
 */

import { describe, expect, it } from 'bun:test';

import type { TerminalAvailability, TerminalSession } from '@mangostudio/shared/terminal';
import { useQueryClient } from '@tanstack/react-query';

import {
  terminalKeys,
  useCloseTerminalMutation,
  useOpenTerminalMutation,
  useRenameTerminalMutation,
  useTerminalAvailabilityQuery,
  useTerminalSessionsQuery,
} from '../../../../src/features/terminal/services/terminal-service';
import { ApiError } from '../../../../src/lib/utils';
import { renderHook, waitFor } from '../../../support/harness/render';
import {
  type FetchScenarioMock,
  installFetchScenario,
} from '../../../support/mocks/create-fetch-scenario';

const ENVIRONMENT_ID = 'env-1';
const CHAT_ID = 'chat-1';

type AvailabilityPhase = Pick<
  ReturnType<typeof useTerminalAvailabilityQuery>,
  'status' | 'fetchStatus' | 'error'
>;

/** Preserve the phase and error without copying query data or credentials. */
function describeQueryPhase(phase: AvailabilityPhase | undefined) {
  if (!phase) return null;
  return {
    status: phase.status,
    fetchStatus: phase.fetchStatus,
    error: phase.error ? String(phase.error) : null,
  };
}

/** Describe the method and route the scenario actually received. */
function describeFetchCall([input, init]: Parameters<FetchScenarioMock>) {
  const request = input instanceof Request ? input : undefined;
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  try {
    const url = new URL(rawUrl, 'http://localhost');
    return { method, path: url.pathname };
  } catch {
    return { method, urlError: 'invalid URL' };
  }
}

/**
 * Report request, cache and observer state when availability does not succeed.
 * @example JSON.stringify(describeAvailabilityQuery(observer, cached, calls));
 */
function describeAvailabilityQuery(
  observer: AvailabilityPhase,
  cached: AvailabilityPhase | undefined,
  calls: FetchScenarioMock['mock']['calls']
) {
  return {
    environmentId: ENVIRONMENT_ID,
    observer: describeQueryPhase(observer),
    cache: describeQueryPhase(cached),
    requests: calls.map(describeFetchCall),
  };
}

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

describe('terminal-service', () => {
  const fetchScenario = installFetchScenario();

  describe('availability failure context', () => {
    it('names a missing cache and an observer with no request', () => {
      expect(
        describeAvailabilityQuery(
          { status: 'pending', fetchStatus: 'fetching', error: null },
          undefined,
          []
        )
      ).toEqual({
        environmentId: ENVIRONMENT_ID,
        observer: { status: 'pending', fetchStatus: 'fetching', error: null },
        cache: null,
        requests: [],
      });
    });

    it('distinguishes cache success from a pending observer', () => {
      expect(
        describeAvailabilityQuery(
          { status: 'pending', fetchStatus: 'fetching', error: null },
          { status: 'success', fetchStatus: 'idle', error: null },
          [[`/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`]]
        )
      ).toEqual({
        environmentId: ENVIRONMENT_ID,
        observer: { status: 'pending', fetchStatus: 'fetching', error: null },
        cache: { status: 'success', fetchStatus: 'idle', error: null },
        requests: [{ method: 'GET', path: '/api/terminals/availability' }],
      });
    });

    it('retains errors and request methods without headers or payloads', () => {
      const failed: AvailabilityPhase = {
        status: 'error',
        fetchStatus: 'idle',
        error: new TypeError('fixture unavailable'),
      };
      expect(
        describeAvailabilityQuery(failed, failed, [
          [new URL('https://fixture.invalid/availability'), { method: 'get' }],
          [new Request('https://fixture.invalid/sessions', { method: 'POST' })],
          [
            new Request('https://fixture.invalid/rename', { method: 'POST' }),
            { method: 'patch', headers: { authorization: 'fixture-secret' }, body: 'hidden' },
          ],
        ])
      ).toEqual({
        environmentId: ENVIRONMENT_ID,
        observer: {
          status: 'error',
          fetchStatus: 'idle',
          error: 'TypeError: fixture unavailable',
        },
        cache: {
          status: 'error',
          fetchStatus: 'idle',
          error: 'TypeError: fixture unavailable',
        },
        requests: [
          { method: 'GET', path: '/availability' },
          { method: 'POST', path: '/sessions' },
          { method: 'PATCH', path: '/rename' },
        ],
      });
    });

    it('omits query, fragment and credential sentinels from every request input shape', () => {
      const context = describeAvailabilityQuery(
        { status: 'pending', fetchStatus: 'fetching', error: null },
        undefined,
        [
          [
            'https://user-sentinel:password-sentinel@fixture.invalid/string?secret=query-sentinel#fragment-sentinel',
          ],
          [new URL('https://fixture.invalid/url?secret=url-query-sentinel')],
          [
            new Request('https://fixture.invalid/request?secret=request-query-sentinel', {
              method: 'POST',
            }),
            {
              method: 'patch',
              headers: { authorization: 'header-sentinel' },
              body: 'body-sentinel',
            },
          ],
        ]
      );
      expect(JSON.stringify(context)).not.toContain('sentinel');
      expect(context.requests).toEqual([
        { method: 'GET', path: '/string' },
        { method: 'GET', path: '/url' },
        { method: 'PATCH', path: '/request' },
      ]);
    });

    it('marks an invalid request URL without retaining its input or parser message', () => {
      const context = describeAvailabilityQuery(
        { status: 'pending', fetchStatus: 'fetching', error: null },
        undefined,
        [['http://[malformed-secret-sentinel', { method: 'post' }]]
      );
      expect(JSON.stringify(context)).not.toContain('malformed-secret-sentinel');
      expect(context.requests).toEqual([{ method: 'POST', urlError: 'invalid URL' }]);
      expect(context.observer).toEqual({ status: 'pending', fetchStatus: 'fetching', error: null });
    });
  });

  describe('terminalKeys', () => {
    it('scopes a session list under the environment-wide invalidation prefix', () => {
      const prefix = [...terminalKeys.sessionsForEnvironment(ENVIRONMENT_ID)];
      const scoped = [...terminalKeys.sessions(ENVIRONMENT_ID, CHAT_ID)];

      expect(scoped.slice(0, prefix.length)).toEqual(prefix);
    });

    it('keys an absent chat id as null rather than undefined, so the query key is stable', () => {
      expect(terminalKeys.sessions(ENVIRONMENT_ID)).toEqual([
        'terminals',
        'sessions',
        ENVIRONMENT_ID,
        null,
      ]);
    });
  });

  describe('useTerminalAvailabilityQuery', () => {
    it('fetches availability for the given environment', async () => {
      const availability: TerminalAvailability = {
        environmentId: ENVIRONMENT_ID,
        available: true,
        shells: ['bash'],
        openSessions: 0,
        maxSessions: 4,
      };
      fetchScenario.respondWithJson(
        'GET',
        `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
        { body: availability }
      );

      const { result } = renderHook(() => ({
        query: useTerminalAvailabilityQuery(ENVIRONMENT_ID),
        client: useQueryClient(),
      }));

      await waitFor(() => {
        const { query, client } = result.current;
        const context = describeAvailabilityQuery(
          query,
          client.getQueryState(terminalKeys.availability(ENVIRONMENT_ID)),
          fetchScenario.fetchMock.mock.calls
        );
        expect(query.isSuccess, JSON.stringify(context)).toBe(true);
      });
      expect(result.current.query.data).toEqual(availability);
    });

    it('retains the failing hook API error and captured route', async () => {
      fetchScenario.respondWithJson(
        'GET',
        `/api/terminals/availability?environmentId=${ENVIRONMENT_ID}`,
        {
          status: 503,
          body: { error: 'availability fixture unavailable', code: 'TERMINAL_DISABLED' },
        }
      );
      const { result } = renderHook(() => ({
        query: useTerminalAvailabilityQuery(ENVIRONMENT_ID),
        client: useQueryClient(),
      }));

      await waitFor(() => expect(result.current.query.isError).toBe(true));
      expect(
        describeAvailabilityQuery(
          result.current.query,
          result.current.client.getQueryState(terminalKeys.availability(ENVIRONMENT_ID)),
          fetchScenario.fetchMock.mock.calls
        )
      ).toEqual({
        environmentId: ENVIRONMENT_ID,
        observer: {
          status: 'error',
          fetchStatus: 'idle',
          error: 'ApiError: availability fixture unavailable',
        },
        cache: {
          status: 'error',
          fetchStatus: 'idle',
          error: 'ApiError: availability fixture unavailable',
        },
        requests: [{ method: 'GET', path: '/api/terminals/availability' }],
      });
    });

    it('does not fetch when disabled', () => {
      renderHook(() => useTerminalAvailabilityQuery(ENVIRONMENT_ID, false));

      expect(fetchScenario.fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('useTerminalSessionsQuery', () => {
    it('includes the chat id in the query string when given one', async () => {
      fetchScenario.respondWithJson(
        'GET',
        `/api/terminals?environmentId=${ENVIRONMENT_ID}&chatId=${CHAT_ID}`,
        { body: { sessions: [session()] } }
      );

      const { result } = renderHook(() => useTerminalSessionsQuery(ENVIRONMENT_ID, CHAT_ID));

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data).toEqual([session()]);
    });

    it('omits the chat id when listing every session for the environment', async () => {
      fetchScenario.respondWithJson('GET', `/api/terminals?environmentId=${ENVIRONMENT_ID}`, {
        body: { sessions: [] },
      });

      const { result } = renderHook(() => useTerminalSessionsQuery(ENVIRONMENT_ID, null));

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data).toEqual([]);
    });

    it('surfaces a failed request as an ApiError carrying the server message', async () => {
      fetchScenario.respondWithJson('GET', `/api/terminals?environmentId=${ENVIRONMENT_ID}`, {
        status: 403,
        body: { error: 'Terminals are disabled on this hub.', code: 'TERMINAL_DISABLED' },
      });

      const { result } = renderHook(() => useTerminalSessionsQuery(ENVIRONMENT_ID, null));

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error).toBeInstanceOf(ApiError);
      expect((result.current.error as ApiError).serverMessage).toBe(
        'Terminals are disabled on this hub.'
      );
      expect((result.current.error as ApiError).code).toBe('TERMINAL_DISABLED');
    });
  });

  describe('useOpenTerminalMutation', () => {
    it('posts the open body and resolves the created session', async () => {
      fetchScenario.respondWithJson('POST', '/api/terminals', { body: { session: session() } });

      const { result } = renderHook(() => useOpenTerminalMutation());
      result.current.mutate({ environmentId: ENVIRONMENT_ID, chatId: CHAT_ID });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data).toEqual(session());
      const [, init] = fetchScenario.fetchMock.mock.calls[0] ?? [];
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
      expect(JSON.parse(String(init?.body))).toEqual({
        environmentId: ENVIRONMENT_ID,
        chatId: CHAT_ID,
      });
    });
  });

  describe('useRenameTerminalMutation', () => {
    it('patches the title and resolves the renamed session', async () => {
      const renamed = session({ title: 'build' });
      fetchScenario.respondWithJson('PATCH', '/api/terminals/term-1', {
        body: { session: renamed },
      });

      const { result } = renderHook(() => useRenameTerminalMutation());
      result.current.mutate({ id: 'term-1', body: { title: 'build' } });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data).toEqual(renamed);
    });

    it('reads the list again when the terminal has already ended', async () => {
      const list = `/api/terminals?environmentId=${ENVIRONMENT_ID}`;
      fetchScenario
        .respondWithJson('GET', list, { body: { sessions: [session()] } })
        .respondWithJson('PATCH', '/api/terminals/term-1', {
          status: 404,
          body: { error: 'Terminal session not found.', code: 'NOT_FOUND' },
        });
      const { result } = renderHook(() => ({
        sessions: useTerminalSessionsQuery(ENVIRONMENT_ID, null),
        rename: useRenameTerminalMutation(),
      }));
      await waitFor(() => expect(result.current.sessions.data).toHaveLength(1));
      fetchScenario.respondWithJson('GET', list, { body: { sessions: [] } });

      result.current.rename.mutate({ id: 'term-1', body: { title: 'build' } });

      await waitFor(() => expect(result.current.rename.error).toBeInstanceOf(ApiError));
      await waitFor(() => expect(result.current.sessions.data).toEqual([]));
    });
  });

  describe('useCloseTerminalMutation', () => {
    it('resolves once the hub confirms the session is closed', async () => {
      fetchScenario.respondWithJson('DELETE', '/api/terminals/term-1', { body: { ok: true } });

      const { result } = renderHook(() => useCloseTerminalMutation());
      result.current.mutate('term-1');

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
    });

    /** Closes the one listed terminal, which the hub answers with `status`. */
    async function closeListedTerminal(status: number) {
      const list = `/api/terminals?environmentId=${ENVIRONMENT_ID}`;
      fetchScenario
        .respondWithJson('GET', list, { body: { sessions: [session()] } })
        .respondWithJson('DELETE', '/api/terminals/term-1', {
          status,
          body: { error: 'Terminal session not found.', code: 'NOT_FOUND' },
        });
      const { result } = renderHook(() => ({
        sessions: useTerminalSessionsQuery(ENVIRONMENT_ID, null),
        close: useCloseTerminalMutation(),
      }));
      await waitFor(() => expect(result.current.sessions.data).toHaveLength(1));
      fetchScenario.respondWithJson('GET', list, { body: { sessions: [] } });
      result.current.close.mutate('term-1');
      await waitFor(() => expect(result.current.close.isIdle).toBe(false));
      await waitFor(() => expect(result.current.close.isPending).toBe(false));
      return result;
    }

    it('counts a terminal that has already ended as closed', async () => {
      const result = await closeListedTerminal(404);

      expect(result.current.close.status).toBe('success');
      await waitFor(() => expect(result.current.sessions.data).toEqual([]));
    });

    it('reports another refusal and still reads the list again', async () => {
      const result = await closeListedTerminal(500);

      expect(result.current.close.error).toBeInstanceOf(ApiError);
      await waitFor(() => expect(result.current.sessions.data).toEqual([]));
    });
  });
});
