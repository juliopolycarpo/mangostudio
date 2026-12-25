import { writeSync } from 'node:fs';
import { isatty } from 'node:tty';

/** Ctrl+C, a supervisor or `timeout`, and a terminal that closes. */
const CANCEL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

type CancelSignal = (typeof CANCEL_SIGNALS)[number];

/**
 * How long a repeated signal is taken for a copy of the first one. `timeout` signals the whole
 * process group while the npm wrapper forwards its own copy, so one request often arrives twice.
 */
export const REPEATED_SIGNAL_GRACE_MS = 5_000;

/** The process, as far as signals go. Replaceable in tests. */
export interface SignalHost {
  on(signal: CancelSignal, listener: () => void): void;
  off(signal: CancelSignal, listener: () => void): void;
  /** Ends the process by `signal`; called once no listener is left to catch it. */
  endBy(signal: CancelSignal): void;
  now(): number;
  /** Whether the command writes to a terminal, so that somebody watches it. */
  readonly onTerminal: boolean;
  /** Shows a line to the person at the terminal, which may be gone. */
  notify(line: string): void;
}

const processSignalHost: SignalHost = {
  on: (signal, listener) => void process.on(signal, listener),
  off: (signal, listener) => void process.off(signal, listener),
  endBy: (signal) => void process.kill(process.pid, signal),
  now: () => performance.now(),
  onTerminal: isatty(process.stdout.fd) || isatty(process.stderr.fd),
  notify(line) {
    try {
      writeSync(process.stderr.fd, `${line}\n`);
    } catch {
      // A terminal that cannot show the line must not stop the clean-up.
    }
  },
};

/**
 * Calls `cancel` on the first signal and keeps the process alive for the clean-up that follows.
 * Without a listener the next signal would end the process halfway, so the listeners stay until
 * the returned function removes them.
 *
 * SIGINT or SIGTERM ends the process at once when it comes `REPEATED_SIGNAL_GRACE_MS` or more
 * after the first signal: that is a person whose clean-up hangs. A closed terminal never does.
 *
 * With its output in a file, as `nohup` leaves it, the command outlives the terminal. It still
 * listens for SIGHUP: a listener undoes the `nohup` that ignored it, but having none would end
 * a command that was only redirected halfway.
 *
 * @example
 * const stopListening = cancelOnSignal(() => controller.abort());
 * try { await work(controller.signal); } finally { stopListening(); }
 */
export function cancelOnSignal(
  cancel: () => void,
  host: SignalHost = processSignalHost
): () => void {
  let cancelledAt: number | undefined;
  const listeners = CANCEL_SIGNALS.map((signal) => ({
    signal,
    listener() {
      if (signal === 'SIGHUP' && !host.onTerminal) return;
      if (cancelledAt === undefined) {
        cancelledAt = host.now();
        cancel();
        if (signal === 'SIGINT') {
          host.notify(
            `Canceling and removing temporary files. If this hangs, press Ctrl+C again after ${REPEATED_SIGNAL_GRACE_MS / 1000} seconds to stop at once and leave them behind.`
          );
        }
        return;
      }
      if (signal === 'SIGHUP' || host.now() - cancelledAt < REPEATED_SIGNAL_GRACE_MS) return;
      stopListening();
      host.endBy(signal);
    },
  }));
  const stopListening = () => {
    for (const { signal, listener } of listeners) host.off(signal, listener);
  };
  for (const { signal, listener } of listeners) host.on(signal, listener);
  return stopListening;
}
