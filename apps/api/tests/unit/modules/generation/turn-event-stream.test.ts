import { describe, expect, it } from 'bun:test';

import { DISK_FULL_MESSAGE } from '../../../../src/lib/disk-full';
import type { StreamEvent } from '../../../../src/modules/generation/application/stream-text-turn-types';
import { turnEventStreamResponse } from '../../../../src/modules/generation/http/turn-event-stream';
import { parseSseEvents } from '../../../integration/routes/_respond-stream-helpers';

async function* turnThatThrows(error: unknown): AsyncGenerator<StreamEvent> {
  await Promise.resolve();
  yield { type: 'text', text: 'partial' };
  throw error;
}

describe('turnEventStreamResponse', () => {
  it('sends each event, then settles the turn once and closes', async () => {
    async function* turn(): AsyncGenerator<StreamEvent> {
      await Promise.resolve();
      yield { type: 'text', text: 'hi' };
      yield { type: 'done', messageId: 'm1', generationTime: '1.0s' };
    }
    let settledCount = 0;
    const response = turnEventStreamResponse({
      events: turn(),
      abortController: new AbortController(),
      onSettled: () => (settledCount += 1),
      fallbackError: 'Turn failed',
    });

    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(parseSseEvents(await response.text())).toEqual([
      { type: 'text', text: 'hi', done: false },
      { type: 'done', messageId: 'm1', generationTime: '1.0s', done: true },
    ]);
    expect(settledCount).toBe(1);
  });

  it.each([
    [new Error('provider broke'), 'provider broke'],
    ['not an error object', 'Turn failed'],
    [
      Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
      DISK_FULL_MESSAGE,
    ],
  ])('ends with one error event when the turn throws %p', async (thrown, expected) => {
    let settledCount = 0;
    const response = turnEventStreamResponse({
      events: turnThatThrows(thrown),
      abortController: new AbortController(),
      onSettled: () => (settledCount += 1),
      fallbackError: 'Turn failed',
    });

    expect(parseSseEvents(await response.text())).toEqual([
      { type: 'text', text: 'partial', done: false },
      expect.objectContaining({ type: 'error', error: expected, done: true }),
    ]);
    expect(settledCount).toBe(1);
  });

  it('sends no error for a turn that threw because it was stopped', async () => {
    const abortController = new AbortController();
    abortController.abort('user_cancelled');
    const response = turnEventStreamResponse({
      events: turnThatThrows(new Error('aborted')),
      abortController,
      onSettled: () => undefined,
      fallbackError: 'Turn failed',
    });

    expect(parseSseEvents(await response.text()).map((event) => event.type)).toEqual(['text']);
  });

  it('aborts the turn when the browser leaves, and still drains it to the end', async () => {
    const abortController = new AbortController();
    const settled = Promise.withResolvers<void>();
    let finalized = false;
    async function* turn(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'hi' };
      await new Promise<void>((resolve) =>
        abortController.signal.addEventListener('abort', () => resolve(), { once: true })
      );
      yield { type: 'text', text: 'after the browser left' };
      finalized = true;
    }
    const response = turnEventStreamResponse({
      events: turn(),
      abortController,
      onSettled: () => settled.resolve(),
      fallbackError: 'Turn failed',
    });
    const reader = response.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await settled.promise;

    expect(abortController.signal.reason).toBe('client_disconnect');
    expect(finalized).toBe(true);
  });
});
