import { createDiagnosticLogger } from '../lib/logger';

export interface PeriodicSweep {
  /** Runs the sweep now, or returns the run already in flight. Never rejects. */
  run(): Promise<void>;
  /** Clears the timer and waits for an in-flight run to settle. */
  stop(): Promise<void>;
}

export interface PeriodicSweepOptions {
  /** Logger scope a failed run is reported under. */
  scope: string;
  intervalMs: number;
  sweep: () => Promise<unknown>;
}

/**
 * Runs a sweep on a timer that does not keep the process alive, never two at
 * once. A failed run is logged and the next one still happens.
 *
 * @example
 * const sweep = startPeriodicSweep({ scope: 'orphans', intervalMs: 60_000, sweep: removeOrphans });
 * await sweep.stop();
 */
export function startPeriodicSweep(options: PeriodicSweepOptions): PeriodicSweep {
  const { scope, intervalMs, sweep } = options;
  const logger = createDiagnosticLogger(scope);
  let inFlight: Promise<void> | null = null;

  const run = (): Promise<void> => {
    if (inFlight) return inFlight;

    inFlight = sweep()
      .then(() => undefined)
      .catch((error: unknown) => logger.error('sweep_failed', { error }))
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();

  return {
    run,
    async stop(): Promise<void> {
      clearInterval(timer);
      await inFlight;
    },
  };
}
