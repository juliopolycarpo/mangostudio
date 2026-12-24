import { afterAll, describe, expect, it } from 'bun:test';

import type { getAuth } from '../../../src/auth';
import { useAuthStartupTracking } from '../../support/harness/auth-startup';

type AuthContext = Awaited<ReturnType<typeof getAuth>['$context']>;

const trackAuthStartup = useAuthStartupTracking();

const settled: string[] = [];

// Registered after the harness hook, so it runs behind it.
afterAll(() => {
  expect(settled, '(auth startup): expected the file to wait for both instances').toEqual([
    'started',
    'failed',
  ]);
});

/** An auth instance whose start-up ends `delayMs` from now, with an error when `failure` is given. */
function startingAuth(delayMs: number, outcome: string, failure?: Error) {
  const startup = Promise.withResolvers<AuthContext>();
  setTimeout(() => {
    settled.push(outcome);
    if (failure) startup.reject(failure);
    else startup.resolve({} as AuthContext);
  }, delayMs);
  return { $context: startup.promise };
}

describe('useAuthStartupTracking', () => {
  it('returns the instance it was given', () => {
    const auth = startingAuth(20, 'started');

    expect(trackAuthStartup(auth)).toBe(auth);
  });

  it('waits for an instance that fails to start, without failing the file', () => {
    trackAuthStartup(startingAuth(40, 'failed', new Error('no database')));

    expect(settled).toEqual([]);
  });
});
