import { describe, expect, it } from 'bun:test';

import { mergeAsyncIterables } from '../../../src/lib/merge-async-iterables';

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

async function* emit<T>(...items: T[]): AsyncGenerator<T> {
  for (const item of items) {
    await Promise.resolve();
    yield item;
  }
}

describe('mergeAsyncIterables', () => {
  it('ends at once with no sources, and with sources that yield nothing', async () => {
    expect(await collect(mergeAsyncIterables([]))).toEqual([]);
    expect(await collect(mergeAsyncIterables([emit(), emit()]))).toEqual([]);
  });

  it('delivers an item while another source is still blocked', async () => {
    const gate = Promise.withResolvers<void>();
    async function* blocked(): AsyncGenerator<string> {
      await gate.promise;
      yield 'slow';
    }
    const merged = mergeAsyncIterables([blocked(), emit('a', 'b')]);

    expect((await merged.next()).value).toBe('a');
    expect((await merged.next()).value).toBe('b');
    gate.resolve();
    expect(await collect(merged)).toEqual(['slow']);
  });

  it('keeps the order of each source and loses nothing', async () => {
    const items = await collect(mergeAsyncIterables([emit(1, 2, 3), emit(10, 20, 30, 40)]));

    expect(items.filter((item) => item < 10)).toEqual([1, 2, 3]);
    expect(items.filter((item) => item >= 10)).toEqual([10, 20, 30, 40]);
  });

  it('resumes a source only after its item was consumed', async () => {
    const log: string[] = [];
    async function* source(): AsyncGenerator<string> {
      await Promise.resolve();
      yield 'item';
      log.push('resumed');
    }
    for await (const item of mergeAsyncIterables([source()])) {
      await Bun.sleep(1);
      log.push(`consumed ${item}`);
    }

    expect(log).toEqual(['consumed item', 'resumed']);
  });

  it('drains the other sources before it throws the first error', async () => {
    async function* failing(): AsyncGenerator<string> {
      await Promise.resolve();
      yield* [];
      throw new Error('first source failed');
    }
    const received: string[] = [];
    const consume = async () => {
      for await (const item of mergeAsyncIterables([failing(), emit('a', 'b', 'c')])) {
        received.push(item);
      }
    };

    await expect(consume()).rejects.toThrow('first source failed');
    expect(received).toEqual(['a', 'b', 'c']);
  });

  it('closes its sources when the consumer stops early', async () => {
    let closed = false;
    async function* source(): AsyncGenerator<string> {
      try {
        await Promise.resolve();
        yield 'first';
        yield 'second';
      } finally {
        closed = true;
      }
    }
    for await (const _item of mergeAsyncIterables([source()])) break;

    expect(closed).toBe(true);
  });
});
