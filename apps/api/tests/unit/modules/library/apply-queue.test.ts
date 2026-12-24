import { describe, expect, it } from 'bun:test';

import { serializeLibraryWrite } from '../../../../src/modules/library/application/apply-queue';

describe('serializeLibraryWrite', () => {
  it('runs writes one at a time in call order, past one that fails', async () => {
    const events: string[] = [];
    const { promise: firstMayFinish, resolve: finishFirst } = Promise.withResolvers<void>();

    const first = serializeLibraryWrite(async () => {
      events.push('first starts');
      await firstMayFinish;
      events.push('first fails');
      throw new Error('disk full');
    });
    const second = serializeLibraryWrite(() => {
      events.push('second starts');
      return Promise.resolve('done');
    });
    await Bun.sleep(0);
    expect(events).toEqual(['first starts']);

    finishFirst();
    await expect(first).rejects.toThrow('disk full');
    expect(await second).toBe('done');
    expect(events).toEqual(['first starts', 'first fails', 'second starts']);
  });
});
