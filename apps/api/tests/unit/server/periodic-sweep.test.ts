import { afterEach, describe, expect, it, jest, mock } from 'bun:test';

import { startPeriodicSweep } from '../../../src/server/periodic-sweep';

afterEach(() => {
  jest.useRealTimers();
});

describe('startPeriodicSweep', () => {
  it('runs on the interval until it is stopped', async () => {
    jest.useFakeTimers();
    const work = mock(() => Promise.resolve());
    const sweep = startPeriodicSweep({
      scope: 'periodic-sweep-test',
      intervalMs: 1_000,
      sweep: work,
    });

    expect(work.mock.calls.length).toBe(0);
    jest.advanceTimersByTime(1_000);
    expect(work.mock.calls.length).toBe(1);

    await sweep.stop();
    jest.advanceTimersByTime(5_000);
    expect(work.mock.calls.length).toBe(1);
  });

  it('logs a failed run instead of rejecting, so the next run still happens', async () => {
    const work = mock(() => Promise.reject(new Error('database is locked')));
    const sweep = startPeriodicSweep({
      scope: 'periodic-sweep-test',
      intervalMs: 60_000,
      sweep: work,
    });

    await expect(sweep.run()).resolves.toBeUndefined();
    await expect(sweep.run()).resolves.toBeUndefined();
    expect(work.mock.calls.length).toBe(2);
    await sweep.stop();
  });

  it('waits for the run in flight when stopped', async () => {
    const running = Promise.withResolvers<void>();
    const sweep = startPeriodicSweep({
      scope: 'periodic-sweep-test',
      intervalMs: 60_000,
      sweep: () => running.promise,
    });
    void sweep.run();
    let stopped = false;
    const stopping = sweep.stop().then(() => {
      stopped = true;
    });

    await Bun.sleep(0);
    expect(stopped).toBe(false);
    running.resolve();
    await stopping;
    expect(stopped).toBe(true);
  });
});
