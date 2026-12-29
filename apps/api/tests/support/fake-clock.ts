import { jest } from 'bun:test';

/** `bun:test`'s fake timers have an async advance that its type declarations omit. */
interface AsyncAdvancingJest {
  advanceTimersByTimeAsync(ms: number): Promise<void>;
}

/**
 * Moves the fake clock forward and lets every promise continuation the due timers
 * released run before it returns, so a test can step a call that awaits timers.
 * Needs `jest.useFakeTimers()`.
 *
 * @example
 * jest.useFakeTimers();
 * await advanceFakeClock(1_000);
 */
export function advanceFakeClock(ms: number): Promise<void> {
  return (jest as unknown as AsyncAdvancingJest).advanceTimersByTimeAsync(ms);
}

export const FAKE_CLOCK_STEP_MS = 1_000;
const FAKE_CLOCK_LIMIT_MS = 600_000;

export type FakeClockOutcome<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected'; readonly error: unknown }
  | { readonly status: 'pending'; readonly elapsedMs: number };

/**
 * Advances the fake clock until `call` settles or ten fake minutes pass. Needs
 * `jest.useFakeTimers()`.
 */
export async function runOnFakeClock<T>(call: Promise<T>): Promise<FakeClockOutcome<T>> {
  let outcome: FakeClockOutcome<T> | undefined;
  call.then(
    (value) => (outcome = { status: 'resolved', value }),
    (error: unknown) => (outcome = { status: 'rejected', error })
  );
  let elapsedMs = 0;
  while (!outcome && elapsedMs < FAKE_CLOCK_LIMIT_MS) {
    await advanceFakeClock(FAKE_CLOCK_STEP_MS);
    elapsedMs += FAKE_CLOCK_STEP_MS;
  }
  return outcome ?? { status: 'pending', elapsedMs };
}

/** How a {@link runOnFakeClock} call ended, for an assertion message. */
export function describeFakeClockOutcome(outcome: FakeClockOutcome<unknown>): string {
  if (outcome.status === 'resolved') return 'resolved';
  if (outcome.status === 'pending') return `still pending after ${outcome.elapsedMs} ms`;
  return outcome.error instanceof Error
    ? `${outcome.error.name}: ${outcome.error.message}`
    : String(outcome.error);
}
