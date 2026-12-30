import { describe, expect, it } from 'bun:test';

import {
  cancelOnSignal,
  REPEATED_SIGNAL_GRACE_MS,
  type SignalHost,
} from '../../../src/cli/cancel-on-signal';

type Signal = Parameters<SignalHost['on']>[0];

/** A process that dies by a signal nobody listens for, like a real one. */
class FakeSignalHost implements SignalHost {
  readonly listeners = new Map<Signal, () => void>();
  readonly lines: string[] = [];
  endedBy: Signal | undefined;
  private time = 0;

  constructor(readonly onTerminal: boolean) {}

  on(signal: Signal, listener: () => void) {
    this.listeners.set(signal, listener);
  }
  off(signal: Signal, listener: () => void) {
    if (this.listeners.get(signal) === listener) this.listeners.delete(signal);
  }
  endBy(signal: Signal) {
    if (this.listeners.has(signal))
      throw new Error(`expected no listener left for ${signal} | received: one that catches it`);
    this.endedBy = signal;
  }
  now = () => this.time;
  notify(line: string) {
    this.lines.push(line);
  }

  receive(signal: Signal, afterMs = 0) {
    this.time += afterMs;
    const listener = this.listeners.get(signal);
    if (listener) listener();
    else this.endedBy = signal;
  }
}

function listening({ onTerminal = true } = {}) {
  const host = new FakeSignalHost(onTerminal);
  const cancellations: number[] = [];
  const stopListening = cancelOnSignal(() => cancellations.push(host.now()), host);
  return { host, cancellations, stopListening };
}

describe('cancelOnSignal', () => {
  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'cancels once and survives a second %s',
    (signal) => {
      const { host, cancellations } = listening();
      host.receive(signal);
      host.receive(signal, REPEATED_SIGNAL_GRACE_MS - 1);
      expect({ cancellations, endedBy: host.endedBy }).toEqual({
        cancellations: [0],
        endedBy: undefined,
      });
    }
  );

  it.each(['SIGINT', 'SIGTERM'] as const)('lets a later %s end a clean-up that hangs', (signal) => {
    const { host, cancellations } = listening();
    host.receive('SIGTERM');
    host.receive(signal, REPEATED_SIGNAL_GRACE_MS);
    expect({ cancellations, endedBy: host.endedBy }).toEqual({
      cancellations: [0],
      endedBy: signal,
    });
  });

  it('keeps cleaning up when the terminal closes long after Ctrl+C', () => {
    const { host } = listening();
    host.receive('SIGINT');
    host.receive('SIGHUP', REPEATED_SIGNAL_GRACE_MS * 2);
    expect(host.endedBy).toBeUndefined();
  });

  it('tells only a person who pressed Ctrl+C how to stop at once', () => {
    const interrupted = listening().host;
    interrupted.receive('SIGINT');
    expect(interrupted.lines).toEqual([expect.stringContaining('press Ctrl+C again')]);

    const terminated = listening().host;
    terminated.receive('SIGTERM');
    expect(terminated.lines).toEqual([]);
  });

  it('goes on when the terminal closes and nobody watches the output, as under nohup', () => {
    const { host, cancellations } = listening({ onTerminal: false });
    host.receive('SIGHUP');
    expect({ cancellations, endedBy: host.endedBy }).toEqual({
      cancellations: [],
      endedBy: undefined,
    });
    host.receive('SIGTERM');
    expect(cancellations, 'expected SIGTERM to cancel without a terminal').toHaveLength(1);
  });

  it('gives the signals back when the work is over', () => {
    const { host, stopListening } = listening();
    stopListening();
    expect([...host.listeners.keys()]).toEqual([]);
  });
});
