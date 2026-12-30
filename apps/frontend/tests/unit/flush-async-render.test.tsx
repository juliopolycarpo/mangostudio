import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { useEffect, useState } from 'react';

import { flushAsyncRender, render, screen } from '../support/harness/render';

const TIMER_SPACING_MS = 25;

/**
 * Fires zero-delay timers in the order they were set, a fixed distance apart.
 * Real ones that expire in the same turn all run together, which hides how many
 * turns the flush waits for unless the machine is busy.
 */
function spaceZeroDelayTimers() {
  const realSetTimeout = globalThis.setTimeout;
  let nextAt = 0;
  return spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: () => void,
    delay?: number
  ) => {
    if (delay) return realSetTimeout(callback, delay);
    nextAt = Math.max(nextAt, performance.now()) + TIMER_SPACING_MS;
    return realSetTimeout(callback, nextAt - performance.now());
  }) as typeof setTimeout);
}

/**
 * Settles the way a React Query observer does: the response resolves first, and
 * only then is the timer set that announces it.
 */
function AnnouncedByTimer({ response }: { response: Promise<string> }) {
  const [text, setText] = useState('pending');
  useEffect(() => {
    void response.then((value) => setTimeout(() => setText(value), 0));
  }, [response]);
  return <p>{text}</p>;
}

describe('flushAsyncRender', () => {
  let spacedTimers: ReturnType<typeof spaceZeroDelayTimers> | undefined;
  afterEach(() => spacedTimers?.mockRestore());

  it('waits for a timer set after the response resolved', async () => {
    let answer!: (value: string) => void;
    const response = new Promise<string>((resolve) => {
      answer = resolve;
    });
    render(<AnnouncedByTimer response={response} />);

    spacedTimers = spaceZeroDelayTimers();
    answer('settled');
    await flushAsyncRender();

    expect(screen.getByRole('paragraph').textContent).toBe('settled');
  });
});
