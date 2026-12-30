export interface KeyedLock {
  /** Waits for every earlier holder of `key`, then returns the release function. */
  acquire(key: string): Promise<() => void>;
  /** Runs `operation` while holding `key`, releasing it however the operation ends. */
  runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T>;
  /** Keys held or waited for. */
  readonly size: number;
}

/**
 * A first-come, first-served lock per key, for this process only. A caller takes
 * its place in the queue synchronously, so the order is the call order. Each lock
 * has its own keys; the lock is not reentrant and waiting cannot be cancelled.
 *
 * @example
 * const userLock = createKeyedLock();
 * await userLock.runExclusive(userId, () => createKey(userId));
 */
export function createKeyedLock(): KeyedLock {
  const tails = new Map<string, Promise<void>>();

  const acquire = async (key: string): Promise<() => void> => {
    const previous = tails.get(key) ?? Promise.resolve();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const tail = previous.then(() => released);
    tails.set(key, tail);
    await previous;
    return () => {
      release();
      // A later caller has already queued behind this one and owns the entry.
      if (tails.get(key) === tail) tails.delete(key);
    };
  };

  return {
    acquire,
    async runExclusive(key, operation) {
      const release = await acquire(key);
      try {
        return await operation();
      } finally {
        release();
      }
    },
    get size() {
      return tails.size;
    },
  };
}
