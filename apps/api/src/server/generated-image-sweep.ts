import { type PeriodicSweep, startPeriodicSweep } from './periodic-sweep';

export const GENERATED_IMAGE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface GeneratedImageSweepOptions {
  /**
   * A pass that must settle before the sweep reads anything. Streaming turns
   * keep their latest image parts in checkpoint deltas until the stale-turn
   * reconcile pass folds them into the message rows, so a sweep that ran ahead
   * of that pass could see a delta-only file as unreferenced. A rejection counts
   * as settled: the sweep is guarded by the file age as well.
   */
  after?: Promise<unknown>;
}

/**
 * Runs the unreferenced-image sweep once now and then on a timer, never two at
 * once. The first run is not awaited by the caller: reclaiming disk space must
 * not delay the server from listening. Stopping clears the timer and waits for
 * an in-flight sweep to settle.
 */
export function startGeneratedImageSweep(
  sweep: () => Promise<unknown>,
  options: GeneratedImageSweepOptions = {}
): PeriodicSweep {
  return startPeriodicSweep({
    scope: 'generated-image-sweep',
    intervalMs: GENERATED_IMAGE_SWEEP_INTERVAL_MS,
    sweep,
    runAtStart: true,
    after: options.after,
  });
}
