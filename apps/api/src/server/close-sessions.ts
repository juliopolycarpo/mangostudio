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
