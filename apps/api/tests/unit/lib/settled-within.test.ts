import { describe, expect, it } from 'bun:test';

import { settledWithin } from '../../../src/lib/settled-within';

/** Long enough that only the settled promise can end the wait within a test. */
const NEVER_REACHED_MS = 60_000;

describe('settledWithin', () => {
  it('ends with a promise that settles, whichever way', async () => {
    await settledWithin(Promise.resolve('done'), NEVER_REACHED_MS);
    await settledWithin(Promise.reject(new Error('refused')), NEVER_REACHED_MS);
  });

  it('stops waiting for a promise that never settles', async () => {
    const outcome = await Promise.race([
      settledWithin(new Promise(() => undefined), 5).then(() => 'gave up'),
      Bun.sleep(2_000).then(() => 'still waiting'),
    ]);

    expect(outcome).toBe('gave up');
  });
});
