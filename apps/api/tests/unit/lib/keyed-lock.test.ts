import { describe, expect, it } from 'bun:test';

import { createKeyedLock } from '../../../src/lib/keyed-lock';

/** Lets every settled promise run its continuations. */
const settle = () => Bun.sleep(0);

describe('createKeyedLock', () => {
  it('runs one key in call order, one at a time', async () => {
    const lock = createKeyedLock();
    const events: string[] = [];
    const gates = [0, 1, 2].map(() => Promise.withResolvers<void>());
    const runs = gates.map((gate, index) =>
      lock.runExclusive('a', async () => {
        events.push(`start ${index}`);
        await gate.promise;
        events.push(`end ${index}`);
      })
    );

    // The later ones are free to finish first; the lock must not let them start.
    gates[2]?.resolve();
    gates[1]?.resolve();
    await settle();
    expect(events).toEqual(['start 0']);

    gates[0]?.resolve();
    await Promise.all(runs);
    expect(events).toEqual(['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('does not make different keys, or different locks, wait for each other', async () => {
    const lock = createKeyedLock();
    const release = await lock.acquire('a');

    expect(await lock.runExclusive('b', () => Promise.resolve('other key'))).toBe('other key');
    expect(await createKeyedLock().runExclusive('a', () => Promise.resolve('other lock'))).toBe(
      'other lock'
    );
    release();
  });

  it('rejects with the operation error and hands the key to the next caller', async () => {
    const lock = createKeyedLock();
    const failed = lock.runExclusive('a', () => Promise.reject(new Error('operation failed')));
    const next = lock.runExclusive('a', () => Promise.resolve('ran'));

    await expect(failed).rejects.toThrow('operation failed');
    expect(await next).toBe('ran');
  });

  it('keeps a key while someone waits for it and forgets it afterwards', async () => {
    const lock = createKeyedLock();
    const releaseFirst = await lock.acquire('a');
    const second = lock.acquire('a');

    releaseFirst();
    expect(lock.size).toBe(1);
    const third = lock.acquire('a');
    const releaseSecond = await second;
    let thirdHeld = false;
    void third.then(() => {
      thirdHeld = true;
    });
    await settle();
    expect(thirdHeld).toBe(false);

    releaseSecond();
    (await third)();
    expect(lock.size).toBe(0);
  });

  it('ignores a second release instead of freeing the next holder', async () => {
    const lock = createKeyedLock();
    const releaseFirst = await lock.acquire('a');
    const second = lock.acquire('a');
    releaseFirst();
    await second;

    releaseFirst();
    let thirdHeld = false;
    void lock.acquire('a').then(() => {
      thirdHeld = true;
    });
    await settle();
    expect(thirdHeld).toBe(false);
  });
});
