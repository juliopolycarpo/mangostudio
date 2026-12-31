import { describe, expect, it } from 'bun:test';

import { closeSessions } from '../../../src/server/close-sessions';

describe('closeSessions', () => {
  it('starts every close while the first is still waiting', async () => {
    const silentRuntime = Promise.withResolvers<void>();
    const started: string[] = [];
    const closing = closeSessions([
      () => {
        started.push('external sessions');
        return silentRuntime.promise;
      },
      () => {
        started.push('terminals');
        return Promise.resolve();
      },
    ]);

    expect(started).toEqual(['external sessions', 'terminals']);
    silentRuntime.resolve();
    expect(await closing).toEqual([]);
  });

  it('returns every failure once all closes have settled', async () => {
    const refused = new Error('refused');
    const broken = new Error('broken');
    let lastClosed = false;

    const failures = await closeSessions([
      () => Promise.reject(refused),
      () => {
        throw broken;
      },
      async () => {
        await Bun.sleep(1);
        lastClosed = true;
      },
    ]);

    expect(failures).toEqual([refused, broken]);
    expect(lastClosed).toBe(true);
  });
});
