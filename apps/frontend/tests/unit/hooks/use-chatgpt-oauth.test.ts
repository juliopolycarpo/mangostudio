import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';

import { ApiError } from '../../../src/lib/utils';
import { act, renderHook, waitFor } from '../../support/harness/render';
import { advanceTimersByTimeAsync } from '../../support/harness/timers';

const mockStartChatGptOAuth = jest.fn();
const mockGetChatGptOAuthStatus = jest.fn();
const mockCancelChatGptOAuth = jest.fn();

void mock.module('../../../src/features/settings/connectors/api', () => ({
  startChatGptOAuth: (...args: unknown[]) => mockStartChatGptOAuth(...args),
  getChatGptOAuthStatus: (...args: unknown[]) => mockGetChatGptOAuthStatus(...args),
  cancelChatGptOAuth: (...args: unknown[]) => mockCancelChatGptOAuth(...args),
}));

const { useChatGptOAuth } =
  await import('../../../src/features/settings/connectors/hooks/use-chatgpt-oauth');

function makePopup() {
  return {
    location: { href: '' },
    close: jest.fn(),
  } as unknown as Window;
}

describe('useChatGptOAuth', () => {
  beforeEach(() => {
    mockStartChatGptOAuth.mockReset();
    mockGetChatGptOAuthStatus.mockReset();
    mockCancelChatGptOAuth.mockReset();
    mockCancelChatGptOAuth.mockResolvedValue(undefined);
  });

  it('polls until completion and calls onSuccess', async () => {
    const popup = makePopup();
    const onSuccess = jest.fn().mockResolvedValue(undefined);
    mockStartChatGptOAuth.mockResolvedValue({
      sessionId: 'session-1',
      authorizeUrl: 'https://chatgpt.example/authorize',
    });
    mockGetChatGptOAuthStatus.mockResolvedValue({
      status: 'completed',
      connectorId: 'connector-1',
    });

    const { result } = renderHook(() =>
      useChatGptOAuth({ messages: en.settings.connectors, onSuccess })
    );

    await act(async () => {
      await result.current.start({ name: 'ChatGPT Plus', popup });
    });

    expect(popup.location.href).toBe('https://chatgpt.example/authorize');
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith('connector-1'));
    expect(mockGetChatGptOAuthStatus).toHaveBeenCalledWith('session-1');
    expect(result.current.phase).toBe('completed');
  });

  it.each([
    [
      'a refused sign-in',
      { error: 'Sign in again.', code: 'CHATGPT_REAUTH_REQUIRED' },
      en.settings.connectors.chatgptDeniedError,
    ],
    [
      'a busy callback port',
      { error: 'Port 1455 is in use.', code: 'PROVIDER_ERROR' },
      en.settings.connectors.chatgptPortBusyError,
    ],
    ['another failure', { error: 'Name already taken.', code: 'CONFLICT' }, 'Name already taken.'],
  ])('names %s when the start request fails', async (_case, body, message) => {
    const popup = makePopup();
    mockStartChatGptOAuth.mockRejectedValue(new ApiError(body));

    const { result } = renderHook(() =>
      useChatGptOAuth({ messages: en.settings.connectors, onSuccess: jest.fn() })
    );
    await act(async () => {
      await result.current.start({ name: 'ChatGPT Plus', popup });
    });

    expect(result.current.phase).toBe('failed');
    expect(result.current.error).toBe(message);
    expect(popup.close).toHaveBeenCalled();
  });

  it('cancels a pending session on unmount', async () => {
    const popup = makePopup();
    mockStartChatGptOAuth.mockResolvedValue({
      sessionId: 'session-cleanup',
      authorizeUrl: 'https://chatgpt.example/authorize',
    });
    mockGetChatGptOAuthStatus.mockResolvedValue({ status: 'pending' });

    const { result, unmount } = renderHook(() =>
      useChatGptOAuth({ messages: en.settings.connectors, onSuccess: jest.fn() })
    );

    await act(async () => {
      await result.current.start({ name: 'ChatGPT Plus', popup });
    });

    unmount();

    expect(mockCancelChatGptOAuth).toHaveBeenCalledWith('session-cleanup');
  });

  it('cancels a session whose start request resolves after the dialog closed', async () => {
    const popup = makePopup();
    let answerStart: (session: unknown) => void = () => undefined;
    mockStartChatGptOAuth.mockReturnValue(
      new Promise((resolve) => {
        answerStart = resolve;
      })
    );

    const { result, unmount } = renderHook(() =>
      useChatGptOAuth({ messages: en.settings.connectors, onSuccess: jest.fn() })
    );
    let started: Promise<void> | undefined;
    act(() => {
      started = result.current.start({ name: 'ChatGPT Plus', popup });
    });
    unmount();
    expect(mockCancelChatGptOAuth).not.toHaveBeenCalled();

    answerStart({
      sessionId: 'session-late',
      authorizeUrl: 'https://chatgpt.example/authorize',
    });
    await started;

    expect(mockCancelChatGptOAuth.mock.calls).toEqual([['session-late']]);
    expect(popup.close).toHaveBeenCalled();
    expect(popup.location.href).toBe('');
  });

  describe('when a status poll fails', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    async function startWaiting(onSuccess = jest.fn()) {
      mockStartChatGptOAuth.mockResolvedValue({
        sessionId: 'session-1',
        authorizeUrl: 'https://chatgpt.example/authorize',
        // A hub whose clock lags this browser's by more than the session lasts.
        expiresAt: Date.now() - 1,
      });
      const hook = renderHook(() =>
        useChatGptOAuth({ messages: en.settings.connectors, onSuccess })
      );
      await act(async () => {
        await hook.result.current.start({ name: 'ChatGPT Plus', popup: makePopup() });
      });
      return hook;
    }

    it.each([
      ['network failure', new TypeError('Failed to fetch')],
      ['server error', new ApiError({ error: 'Database is locked.', code: 'INTERNAL' })],
    ])('keeps waiting through a %s and completes', async (_case, failure) => {
      const onSuccess = jest.fn();
      mockGetChatGptOAuthStatus.mockRejectedValueOnce(failure);
      mockGetChatGptOAuthStatus.mockResolvedValue({
        status: 'completed',
        connectorId: 'connector-1',
      });
      const { result } = await startWaiting(onSuccess);
      expect(result.current.phase).toBe('waiting');

      await advanceTimersByTimeAsync(2_000);
      expect(result.current.phase).toBe('completed');
      expect(onSuccess).toHaveBeenCalledWith('connector-1');
    });

    it('waits until the hub says the session has expired', async () => {
      mockGetChatGptOAuthStatus.mockResolvedValueOnce({ status: 'pending' });
      mockGetChatGptOAuthStatus.mockResolvedValue({ status: 'expired' });
      const { result } = await startWaiting();
      expect(result.current.phase).toBe('waiting');

      await advanceTimersByTimeAsync(2_000);
      expect(result.current.phase).toBe('expired');
      expect(result.current.error).toBe(en.settings.connectors.chatgptExpiredError);
    });

    it('fails at once when the hub no longer knows the session', async () => {
      mockGetChatGptOAuthStatus.mockRejectedValue(
        new ApiError({ error: 'Connector not found.', code: 'NOT_FOUND' })
      );
      const { result } = await startWaiting();

      expect(result.current.phase).toBe('failed');
      expect(result.current.error).toBe('Connector not found.');
    });
  });
});
