import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';

import { type BrowserSession, SessionConnections } from '../../../src/plugins/session-connections';
import { advanceFakeClock } from '../../support/fake-clock';

const DAY_MS = 86_400_000;

/** The stored expiry of each session, as the database would answer it. */
class FakeSessionStore {
  readonly expiries = new Map<string, Date>();
  failing = false;
  reads = 0;

  readonly readExpiry = (sessionId: string): Promise<Date | null> => {
    this.reads += 1;
    if (this.failing) return Promise.reject(new Error('database is locked'));
    return Promise.resolve(this.expiries.get(sessionId) ?? null);
  };
}

let store: FakeSessionStore;
let connections: SessionConnections;

beforeEach(() => {
  jest.useFakeTimers();
  store = new FakeSessionStore();
  connections = new SessionConnections(store.readExpiry);
});

afterEach(() => {
  jest.useRealTimers();
});

function session(id: string, lifetimeMs: number): BrowserSession {
  const expiresAt = new Date(Date.now() + lifetimeMs);
  store.expiries.set(id, expiresAt);
  return { id, userId: 'user-1', expiresAt };
}

/** Tracks a connection and reports how often it was ended. */
function track(tracked: BrowserSession) {
  const connection = { endings: 0, release: () => {} };
  connection.release = connections.track(tracked, () => {
    connection.endings += 1;
  });
  return connection;
}

describe('SessionConnections', () => {
  it('ends every connection of the session that ended, once, and no other', () => {
    const laptop = session('laptop', DAY_MS);
    const first = track(laptop);
    const second = track(laptop);
    const phone = track(session('phone', DAY_MS));

    connections.end('laptop');
    connections.end('laptop');

    expect([first.endings, second.endings, phone.endings]).toEqual([1, 1, 0]);
  });

  it('ends a connection at once when its session ended before it was tracked', () => {
    const laptop = session('laptop', DAY_MS);
    connections.end('laptop');

    expect(track(laptop).endings).toBe(1);
  });

  it('forgets a released connection', async () => {
    const released = track(session('laptop', 1_000));
    released.release();

    connections.end('laptop');
    await advanceFakeClock(2_000);

    expect(released.endings).toBe(0);
    expect(store.reads).toBe(0);
  });

  it('ends a connection when its session expires', async () => {
    const connection = track(session('laptop', 60_000));

    await advanceFakeClock(59_000);
    expect(connection.endings).toBe(0);
    await advanceFakeClock(1_000);
    expect(connection.endings).toBe(1);
  });

  it('follows an expiry that requests moved while the connection was open', async () => {
    const connection = track(session('laptop', 60_000));
    store.expiries.set('laptop', new Date(Date.now() + 90_000));

    await advanceFakeClock(89_000);
    expect(connection.endings).toBe(0);
    await advanceFakeClock(1_000);
    expect(connection.endings).toBe(1);
  });

  it('waits out an expiry further away than one timer can count', async () => {
    const connection = track(session('laptop', 40 * DAY_MS));

    await advanceFakeClock(39 * DAY_MS);
    expect(connection.endings).toBe(0);
    await advanceFakeClock(DAY_MS);
    expect(connection.endings).toBe(1);
  });

  it('ends a connection whose session cannot be read', async () => {
    const connection = track(session('laptop', 1_000));
    store.failing = true;

    await advanceFakeClock(1_000);

    expect(connection.endings).toBe(1);
  });
});
