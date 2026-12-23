import { afterEach, describe, expect, it, jest, mock } from 'bun:test';

import { startPeriodicSweep } from '../../../src/server/periodic-sweep';

afterEach(() => {
  jest.useRealTimers();
});

describe('startPeriodicSweep', () => {
  it('runs on the interval, and at the start only when asked', async () => {
    jest.useFakeTimers();
    const onTimer = mock(() => Promise.resolve());
    const atStart = mock(() => Promise.resolve());
    const base = { scope: 'periodic-sweep-test', intervalMs: 1_000 };
    const sweeps = [
      startPeriodicSweep({ ...base, sweep: onTimer }),
      startPeriodicSweep({ ...base, sweep: atStart, runAtStart: true }),
    ];

    expect([onTimer.mock.calls.length, atStart.mock.calls.length]).toEqual([0, 1]);
    await sweeps[1]?.run();
    jest.advanceTimersByTime(1_000);
    expect([onTimer.mock.calls.length, atStart.mock.calls.length]).toEqual([1, 2]);

    await Promise.all(sweeps.map((sweep) => sweep.stop()));
    jest.advanceTimersByTime(5_000);
    expect([onTimer.mock.calls.length, atStart.mock.calls.length]).toEqual([1, 2]);
  });

  it('waits for the run in flight when stopped', async () => {
    const running = Promise.withResolvers<void>();
    const sweep = startPeriodicSweep({
      scope: 'periodic-sweep-test',
      intervalMs: 60_000,
      sweep: () => running.promise,
      runAtStart: true,
    });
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
