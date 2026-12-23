type Settled<T> = { readonly source: AsyncIterator<T> } & (
  { readonly result: IteratorResult<T> } | { readonly error: unknown }
);

/**
 * Yields the items of every source as they arrive, keeping each source's own
 * order. A source is only asked for its next item once the previous one was
 * consumed, so code after its `yield` runs when it would in a plain
 * `for await`.
 *
 * A source that throws does not cut the others short: they run to the end, and
 * the first error is thrown after that.
 *
 * @example
 * yield* mergeAsyncIterables([runTools(), runImages()]);
 */
export async function* mergeAsyncIterables<T>(
  sources: ReadonlyArray<AsyncIterable<T>>
): AsyncGenerator<T> {
  const active = new Set(sources.map((source) => source[Symbol.asyncIterator]()));
  const settled: Settled<T>[] = [];
  const errors: unknown[] = [];
  let arrival = Promise.withResolvers<void>();

  const pull = (source: AsyncIterator<T>): void => {
    const settle = (entry: Settled<T>) => {
      settled.push(entry);
      arrival.resolve();
    };
    source.next().then(
      (result) => settle({ source, result }),
      (error: unknown) => settle({ source, error })
    );
  };

  try {
    for (const source of active) pull(source);
    while (active.size > 0) {
      const next = settled.shift();
      if (!next) {
        await arrival.promise;
        arrival = Promise.withResolvers<void>();
        continue;
      }
      if ('error' in next) {
        errors.push(next.error);
        active.delete(next.source);
      } else if (next.result.done) {
        active.delete(next.source);
      } else {
        yield next.result.value;
        pull(next.source);
      }
    }
  } finally {
    // Only a consumer that stopped early leaves sources here. Not awaited: a
    // source blocked inside `next()` cannot return until that call settles.
    for (const source of active) source.return?.().catch(() => undefined);
  }
  if (errors.length > 0) throw errors[0];
}
