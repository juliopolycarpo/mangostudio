import { settledWithin } from '../lib/settled-within';

/**
 * Starts every close at once and returns what failed, once all have settled. Each close has a limit
 * of its own for a runtime that stays silent; one after another those limits would add up past the
 * hub's shutdown budget, and the steps behind them would never run.
 *
 * @example
 * failures.push(...(await closeSessions([closeAllMcpClients, () => terminals.closeAll()])));
 */
export async function closeSessions(
  closes: readonly (() => Promise<unknown>)[]
): Promise<unknown[]> {
  const results = await Promise.allSettled(closes.map(async (close) => await close()));
  return results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : []
  );
}

/**
 * Closes the runtime connections, waiting at most `waitMs`. A failure is only warned about: a
 * runtime that is still busy ends by itself once its connection is gone, and a frozen one must not
 * keep the hub from removing its state file and closing the database.
 *
 * @example
 * await closeRuntimes(shutdownRuntimeConnections, 2_000);
 */
export async function closeRuntimes(close: () => Promise<void>, waitMs: number): Promise<void> {
  const closed = close().catch((error: unknown) => {
    console.warn('[api] Runtime connection teardown failed during shutdown:', error);
  });
  await settledWithin(closed, waitMs);
}
