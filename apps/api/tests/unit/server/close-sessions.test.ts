import { describe, expect, it, spyOn } from 'bun:test';

import { closeRuntimes, closeSessions } from '../../../src/server/close-sessions';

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

describe('closeRuntimes', () => {
  it('stops waiting for a frozen runtime', async () => {
    const outcome = await Promise.race([
      closeRuntimes(() => new Promise(() => undefined), 5).then(() => 'went on'),
      Bun.sleep(2_000).then(() => 'still waiting'),
    ]);

    expect(outcome).toBe('went on');
  });

  it('warns about a failed close and goes on', async () => {
    const refused = new Error('refused');
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await closeRuntimes(() => Promise.reject(refused), 60_000);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('teardown failed'), refused);
    } finally {
      warn.mockRestore();
    }
  });
});
