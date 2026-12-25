import { describe, expect, it } from 'bun:test';

import { createRequestQueue } from '../../../src/lib/request-queue';

/** Requests that stay open until the test answers them. */
class HeldRequests {
  readonly sent: string[] = [];
  private readonly answers = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();

  send(name: string): () => Promise<string> {
    return () => {
      this.sent.push(name);
      const answer = Promise.withResolvers<string>();
      this.answers.set(name, answer);
      return answer.promise;
    };
  }

  answer(name: string) {
    this.answers.get(name)?.resolve(name);
  }

  fail(name: string) {
    this.answers.get(name)?.reject(new Error(`${name} failed`));
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createRequestQueue', () => {
  it('sends the next request only when an open one ends, also when it failed', async () => {
    const queue = createRequestQueue(2);
    const held = new HeldRequests();
    const answers = ['a', 'b', 'c', 'd'].map((name) => queue.run(name, held.send(name)));
    await settle();
    expect(held.sent).toEqual(['a', 'b']);

    held.fail('a');
    await expect(answers[0]).rejects.toThrow('a failed');
    await settle();
    expect(held.sent).toEqual(['a', 'b', 'c']);

    held.answer('b');
    expect(await answers[1]).toBe('b');
    await settle();
    expect(held.sent).toEqual(['a', 'b', 'c', 'd']);
  });

  it('sends a request asked for twice while it waits only once', async () => {
    const queue = createRequestQueue(1);
    const held = new HeldRequests();
    void queue.run('a', held.send('a'));
    const first = queue.run('b', held.send('b'));
    const second = queue.run('b', held.send('b again'));

    await settle();
    held.answer('a');
    await settle();
    held.answer('b');

    expect(await Promise.all([first, second])).toEqual(['b', 'b']);
    expect(held.sent).toEqual(['a', 'b']);
  });

  it('sends a request again when the earlier one with its key is already open', async () => {
    const queue = createRequestQueue(2);
    const held = new HeldRequests();
    void queue.run('a', held.send('a'));
    await settle();
    void queue.run('a', held.send('a after an edit'));
    await settle();

    expect(held.sent).toEqual(['a', 'a after an edit']);
  });
});
