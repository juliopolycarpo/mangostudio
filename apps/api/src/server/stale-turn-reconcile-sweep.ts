import { type PeriodicSweep, startPeriodicSweep } from './periodic-sweep';

export const STALE_TURN_RECONCILE_INTERVAL_MS = 15_000;

/**
 * Runs stale-turn reconciliation periodically without overlapping executions.
 * Stopping clears the timer and waits for an in-flight sweep to settle.
 */
export function startStaleTurnReconcileSweep(reconcile: () => Promise<unknown>): PeriodicSweep {
  return startPeriodicSweep({
    scope: 'stale-turn-reconcile',
    intervalMs: STALE_TURN_RECONCILE_INTERVAL_MS,
    sweep: reconcile,
  });
}
