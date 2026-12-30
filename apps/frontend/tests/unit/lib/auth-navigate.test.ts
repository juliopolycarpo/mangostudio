import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';

import { navigateToLoginPage, setAuthNavigate } from '../../../src/lib/auth-navigate';
import { advanceTimersByTimeAsync, useFakeTimers } from '../../support/harness/timers';

function mockHandler() {
  // noop — test-only callback
}

function setPath(pathname: string) {
  window.history.replaceState({}, '', pathname);
}

describe('auth-navigate', () => {
  it('calls the registered handler when navigating', () => {
    let called = false;
    setAuthNavigate(() => {
      called = true;
    });
    navigateToLoginPage();
    expect(called).toBe(true);
  });

  it('does not throw when no handler is set', () => {
    setAuthNavigate(mockHandler);
    navigateToLoginPage();
    setAuthNavigate(null as unknown as () => void);
    expect(() => navigateToLoginPage()).not.toThrow();
  });

  it('replaces the previous handler', () => {
    let first = false;
    let second = false;
    setAuthNavigate(() => {
      first = true;
    });
    setAuthNavigate(() => {
      second = true;
    });
    navigateToLoginPage();
    expect(first).toBe(false);
    expect(second).toBe(true);
  });
});

describe('scheduleLoginRedirect', () => {
  let navigate = jest.fn();

  beforeEach(() => {
    navigate = jest.fn();
    // Vitest reset the module here so the debounce flag could not leak. There
    // is no `jest.resetModules()` under `bun test`, and none is needed: the
    // flag re-arms in the timer's own `finally`, and every case below advances
    // past the 100ms window before it ends.
    useFakeTimers();
    setPath('/');
  });

  afterEach(() => {
    setPath('/');
  });

  async function loadModule() {
    const authNavigate = await import('../../../src/lib/auth-navigate');
    authNavigate.setAuthNavigate(navigate);
    return authNavigate;
  }

  it('navigates after the debounce window', async () => {
    const { scheduleLoginRedirect } = await loadModule();

    scheduleLoginRedirect();
    expect(navigate).not.toHaveBeenCalled();

    await advanceTimersByTimeAsync(100);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('does not navigate multiple times for concurrent calls', async () => {
    const { scheduleLoginRedirect } = await loadModule();

    scheduleLoginRedirect();
    scheduleLoginRedirect();

    await advanceTimersByTimeAsync(100);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('re-arms after the redirect fires so later sessions still redirect', async () => {
    const { scheduleLoginRedirect } = await loadModule();

    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);
    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);

    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('does not navigate when already on /login', async () => {
    setPath('/login');
    const { scheduleLoginRedirect } = await loadModule();

    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);

    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not navigate when already on /signup', async () => {
    setPath('/signup');
    const { scheduleLoginRedirect } = await loadModule();

    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);

    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not navigate when the user reaches an auth route during the debounce', async () => {
    const { scheduleLoginRedirect } = await loadModule();

    scheduleLoginRedirect();
    setPath('/login');
    await advanceTimersByTimeAsync(100);

    expect(navigate).not.toHaveBeenCalled();

    // Flag must re-arm even when the navigate is skipped.
    setPath('/');
    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('reads the session again before it navigates, once per burst', async () => {
    const { scheduleLoginRedirect, setAuthNavigate } = await loadModule();
    const order: string[] = [];
    let finishRefresh: () => void = () => undefined;
    setAuthNavigate(
      () => order.push('navigate'),
      () => {
        order.push('refresh');
        return new Promise<boolean>((resolve) => {
          finishRefresh = () => resolve(false);
        });
      }
    );

    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);
    // Another request is refused while the session is being read.
    scheduleLoginRedirect();
    await advanceTimersByTimeAsync(100);
    expect(order, 'steps before the session is known').toEqual(['refresh']);

    finishRefresh();
    await advanceTimersByTimeAsync(0);
    expect(order, 'steps in all').toEqual(['refresh', 'navigate']);
  });

  describe('when the browser holds a new session', () => {
    /** Longer than the pause after which a second notice is held back. */
    const NOTICE_PAUSE_MS = 10_000;
    let startOfTest = Date.now();

    async function signedInAgain() {
      const authNavigate = await loadModule();
      authNavigate.setAuthNavigate(navigate, () => Promise.resolve(true));
      const reopened = jest.fn();
      const release = authNavigate.onSessionReplaced(reopened);
      // The module remembers when it last gave notice, so every test starts long after the one
      // before it. Fake timers alone start each test at the same real time.
      startOfTest += 60 * NOTICE_PAUSE_MS;
      jest.setSystemTime(startOfTest);
      return { ...authNavigate, reopened, release };
    }

    it('stays on the page and says that connections can open again', async () => {
      const { scheduleLoginRedirect, reopened, release } = await signedInAgain();

      scheduleLoginRedirect();
      await advanceTimersByTimeAsync(100);

      expect({
        navigated: navigate.mock.calls.length,
        reopened: reopened.mock.calls.length,
      }).toEqual({ navigated: 0, reopened: 1 });
      release();
    });

    it('waits for the answer that carries the new cookie before it reads the session', async () => {
      const authNavigate = await loadModule();
      const answer = Promise.withResolvers<string>();
      let cookieArrived = false;
      authNavigate.setAuthNavigate(navigate, () => Promise.resolve(cookieArrived));

      const change = authNavigate.replaceSession(() => answer.promise);
      authNavigate.scheduleLoginRedirect();
      await advanceTimersByTimeAsync(5_000);
      expect(navigate, 'redirects while the password change is running').not.toHaveBeenCalled();

      cookieArrived = true;
      answer.resolve('changed');
      expect(await change).toBe('changed');
      await advanceTimersByTimeAsync(0);
      expect(navigate, 'redirects after the new cookie arrived').not.toHaveBeenCalled();
    });

    it('still redirects after a password change that failed and left no session', async () => {
      const { replaceSession, scheduleLoginRedirect } = await loadModule();

      const change = replaceSession(() => Promise.reject(new Error('hub went away')));
      scheduleLoginRedirect();
      await expect(change).rejects.toThrow('hub went away');
      await advanceTimersByTimeAsync(100);

      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('holds a second notice back, so a refused new session is not retried in a loop', async () => {
      const { scheduleLoginRedirect, reopened, release } = await signedInAgain();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        scheduleLoginRedirect();
        await advanceTimersByTimeAsync(100);
      }
      expect(reopened).toHaveBeenCalledTimes(1);

      await advanceTimersByTimeAsync(NOTICE_PAUSE_MS);
      expect(reopened).toHaveBeenCalledTimes(2);
      release();
    });
  });
});
