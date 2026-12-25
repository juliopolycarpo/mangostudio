/** Runs requests a few at a time; see {@link createRequestQueue}. */
export interface RequestQueue {
  /**
   * Resolves or rejects as `send` does, once a place is free. A request with the key of one
   * that still waits shares its answer: that one was not sent yet, so it is as recent.
   */
  run: <T>(key: string, send: () => Promise<T>) => Promise<T>;
}

/**
 * Keeps at most `maxOpen` requests open and sends the others in order as those end.
 *
 * A browser opens six HTTP/1.1 connections per host, shared by every tab. Requests the hub
 * can leave open for long must not take them all, or nothing else on the page gets through.
 *
 * @example
 * const reads = createRequestQueue(3);
 * await reads.run(serverId, () => readTools(serverId));
 */
export function createRequestQueue(maxOpen: number): RequestQueue {
  const waiting = new Map<string, { answer: Promise<unknown>; start: () => void }>();
  let open = 0;

  const startNext = () => {
    if (open >= maxOpen) return;
    const next = waiting.entries().next();
    if (next.done) return;
    const [key, { start }] = next.value;
    waiting.delete(key);
    open += 1;
    start();
  };

  return {
    run: <T>(key: string, send: () => Promise<T>) => {
      const queued = waiting.get(key);
      // A key names one request, so its answer has the type of this one.
      if (queued) return queued.answer as Promise<T>;

      let start = () => {};
      const turn = new Promise<void>((resolve) => {
        start = resolve;
      });
      const answer = turn.then(send).finally(() => {
        open -= 1;
        startNext();
      });
      waiting.set(key, { answer, start });
      startNext();
      return answer;
    },
  };
}
