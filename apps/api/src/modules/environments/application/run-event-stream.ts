/**
 * The replayable log stream of one detached run.
 *
 * Installs and runtime lifecycle runs outlive the request that starts them, and
 * the console may open late, reload, or be open twice. So every subscriber reads
 * the run from its first event, and a finished run stays readable for a while.
 */

import type { InstallStreamEvent } from '@mangostudio/shared/environments';

type InstallLogStream = Extract<InstallStreamEvent, { type: 'log' }>['stream'];

const MAX_RECENT_RUN_STREAMS = 20;

export interface RunEventStream {
  readonly closed: boolean;
  /** Ignored once the stream is closed. */
  publish(event: InstallStreamEvent): void;
  /** Publishes one log line; the hub's own lines go to `system`. */
  log(line: string, stream?: InstallLogStream): void;
  close(): void;
  /** Every event from the first one, then live ones until the stream closes. */
  subscribe(): AsyncIterableIterator<InstallStreamEvent>;
}

/** The part of a run's stream that a step reporting its progress needs. */
export type RunLog = Pick<RunEventStream, 'log'>;

/**
 * @example
 * const stream = createRunEventStream();
 * stream.log('Starting.');
 * stream.close();
 * for await (const event of stream.subscribe()) console.log(event);
 */
export function createRunEventStream(): RunEventStream {
  const events: InstallStreamEvent[] = [];
  const waiters = new Set<() => void>();
  let closed = false;

  const wake = () => {
    const pending = [...waiters];
    waiters.clear();
    for (const waiter of pending) waiter();
  };

  const publish = (event: InstallStreamEvent): void => {
    if (closed) return;
    events.push(event);
    wake();
  };

  return {
    get closed() {
      return closed;
    },
    publish,
    log(line, stream = 'system') {
      publish({ type: 'log', stream, line, done: false });
    },
    close() {
      if (closed) return;
      closed = true;
      wake();
    },
    // Written by hand because an async generator queues `return()` behind a
    // pending `next()`, so a client that disconnects while the run is quiet
    // would stay subscribed until the next event.
    subscribe() {
      let cursor = 0;
      let ended = false;
      const pending = new Map<() => void, (result: IteratorResult<InstallStreamEvent>) => void>();
      const done = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
      const read = (): IteratorResult<InstallStreamEvent> | null => {
        if (ended) return done();
        if (cursor < events.length) {
          const event = events[cursor] as InstallStreamEvent;
          cursor += 1;
          return { done: false, value: event };
        }
        if (!closed) return null;
        ended = true;
        return done();
      };

      const iterator: AsyncIterableIterator<InstallStreamEvent> = {
        [Symbol.asyncIterator]() {
          return iterator;
        },
        next() {
          const result = read();
          if (result) return Promise.resolve(result);

          return new Promise((resolve) => {
            const waiter = () => {
              const pendingResolve = pending.get(waiter);
              if (!pendingResolve) return;
              const next = read();
              if (!next) {
                waiters.add(waiter);
                return;
              }
              pending.delete(waiter);
              pendingResolve(next);
            };
            pending.set(waiter, resolve);
            waiters.add(waiter);
          });
        },
        return() {
          ended = true;
          const result = done();
          for (const [waiter, resolve] of pending) {
            waiters.delete(waiter);
            resolve(result);
          }
          pending.clear();
          return Promise.resolve(result);
        },
      };
      return iterator;
    },
  };
}

export interface RecentRunStreams {
  remember(runId: string, userId: string, stream: RunEventStream): void;
  /** The run's stream, only for the user who started it. */
  find(runId: string, userId: string): RunEventStream | undefined;
}

/**
 * Keeps streams readable by run id. Past `max`, the oldest closed streams are
 * dropped; an open one belongs to a run in progress and is always kept.
 */
export function createRecentRunStreams(max = MAX_RECENT_RUN_STREAMS): RecentRunStreams {
  const streams = new Map<string, { readonly userId: string; readonly stream: RunEventStream }>();

  return {
    remember(runId, userId, stream) {
      streams.set(runId, { userId, stream });
      for (const [candidateId, candidate] of streams) {
        if (streams.size <= max) return;
        if (candidate.stream.closed) streams.delete(candidateId);
      }
    },
    find(runId, userId) {
      const entry = streams.get(runId);
      return entry?.userId === userId ? entry.stream : undefined;
    },
  };
}
