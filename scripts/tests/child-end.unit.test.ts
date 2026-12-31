import { describe, expect, test } from 'bun:test';

import { answerWithin, childEnd, type ChildEndState } from '../lib/child-end';

class FakeChild implements ChildEndState {
  constructor(
    readonly exitCode: number | null,
    readonly signalCode: string | number | null
  ) {}
}

describe('childEnd', () => {
  test('is null while the child runs', () => {
    expect(childEnd(new FakeChild(null, null))).toBeNull();
  });

  test('names the exit code of a child that exited', () => {
    expect(childEnd(new FakeChild(3, null))).toBe('exit 3');
    expect(childEnd(new FakeChild(0, null))).toBe('exit 0');
  });

  test('names the signal of a child a signal killed, which has no exit code', () => {
    expect(
      childEnd(new FakeChild(null, 'SIGKILL')),
      'expected a signalled child to count as ended'
    ).toBe('signal SIGKILL');
  });
});

describe('answerWithin', () => {
  class RecordedChild {
    readonly signals: string[] = [];
    kill(signal: string): void {
      this.signals.push(signal);
    }
  }

  test('returns the answer of a child that gives one in time, and leaves it alone', async () => {
    const child = new RecordedChild();
    expect(await answerWithin(child, Promise.resolve(3), 5_000)).toEqual({
      answer: 3,
      timedOut: false,
    });
    expect(child.signals).toEqual([]);
  });

  test('kills a child that is too slow and still takes what it had to say', async () => {
    const child = new RecordedChild();
    const { promise, resolve } = Promise.withResolvers<string>();
    child.kill = (signal) => {
      child.signals.push(signal);
      resolve('partial output');
    };
    expect(await answerWithin(child, promise, 10)).toEqual({
      answer: 'partial output',
      timedOut: true,
    });
    expect(child.signals).toEqual(['SIGKILL']);
  });

  test('gives up on a killed child that never answers', async () => {
    const child = new RecordedChild();
    const outcome = await Promise.race([
      answerWithin(child, new Promise<never>(() => undefined), 10),
      Bun.sleep(4_000).then(() => 'still waiting'),
    ]);
    expect(outcome).toEqual({ answer: null, timedOut: true });
    expect(child.signals).toEqual(['SIGKILL']);
  });
});
