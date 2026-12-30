/**
 * Fake timers that also flush React.
 *
 * `vi.advanceTimersByTimeAsync` awaits the promise chains timer callbacks start,
 * but not React's work queue; `act` does that. Callers already inside an `act`
 * get a nested one, which React supports.
 *
 * Fake timers also move `Date.now()`, so code that measures a window by timestamp
 * rather than by timer sees the same jump.
 */

import { vi } from 'bun:test';

import { act } from '@testing-library/react';

export function useFakeTimers(): void {
  vi.useFakeTimers();
}

export async function advanceTimersByTimeAsync(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/**
 * Goes back to real timers without stranding a queued callback.
 *
 * Whatever is still in the fake queue is discarded when real timers come back,
 * and React Query announces every cache change through
 * `notifyManager`'s scheduler — a live `setTimeout(callback, 0)`
 * (`query-core/timeoutManager.js:73`). Drop one of those and the manager never
 * delivers the batch behind it, so a later test in the same file waits forever
 * on a refetch that was requested and simply never announced. Measured: without
 * this flush, one fake-timer test made the next non-fake-timer test in
 * `use-settings-realtime` time out at 5s, while both passed in isolation.
 *
 * Safe from an unconditional `afterEach`: advancing throws when fake timers are
 * not active, so it only drains when they are. The suite-wide `bun.setup.ts`
 * `afterEach` calls it for every test, so a file only calls it explicitly when a
 * test needs real timers back mid-body (e.g. before a `waitFor`).
 */
export async function restoreRealTimers(): Promise<void> {
  if (vi.isFakeTimers()) await advanceTimersByTimeAsync(0);
  vi.useRealTimers();
}
