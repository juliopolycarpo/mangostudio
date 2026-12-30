import { describe, expect, it } from 'bun:test';

import type { InstallStreamEvent } from '@mangostudio/shared/environments';

import {
  createRecentRunStreams,
  createRunEventStream,
} from '../../../../src/modules/environments/application/run-event-stream';

const FIRST: InstallStreamEvent = { type: 'log', stream: 'system', line: 'first', done: false };
const SECOND: InstallStreamEvent = { type: 'log', stream: 'stderr', line: 'second', done: false };

async function collect(source: AsyncIterable<InstallStreamEvent>): Promise<InstallStreamEvent[]> {
  const events: InstallStreamEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

describe('createRunEventStream', () => {
  it('replays every event to each subscriber, whenever it joined', async () => {
    const stream = createRunEventStream();
    stream.log('first');
    const early = collect(stream.subscribe());
    stream.log('second', 'stderr');
    stream.close();

    expect(await early).toEqual([FIRST, SECOND]);
    expect(await collect(stream.subscribe())).toEqual([FIRST, SECOND]);
  });

  it('ignores what is published after it closed', async () => {
    const stream = createRunEventStream();
    stream.log('first');
    stream.close();
    stream.log('second', 'stderr');

    expect(stream.closed).toBe(true);
    expect(await collect(stream.subscribe())).toEqual([FIRST]);
  });

  it('releases a waiting subscriber when the client disconnects', async () => {
    const stream = createRunEventStream();
    stream.log('first');
    const iterator = stream.subscribe();
    expect(await iterator.next()).toEqual({ done: false, value: FIRST });

    const waiting = iterator.next();
    expect(await iterator.return?.()).toEqual({ done: true, value: undefined });
    expect(await waiting).toEqual({ done: true, value: undefined });
  });
});

describe('createRecentRunStreams', () => {
  it('finds a stream only for the user who started the run', () => {
    const recent = createRecentRunStreams();
    const stream = createRunEventStream();
    recent.remember('run-1', 'alice', stream);

    expect(recent.find('run-1', 'alice')).toBe(stream);
    expect(recent.find('run-1', 'bob')).toBeUndefined();
    expect(recent.find('run-2', 'alice')).toBeUndefined();
  });

  it('drops the oldest closed streams past the limit and never an open one', () => {
    const recent = createRecentRunStreams(2);
    const open = createRunEventStream();
    recent.remember('open', 'alice', open);
    for (const runId of ['closed-1', 'closed-2']) {
      const stream = createRunEventStream();
      stream.close();
      recent.remember(runId, 'alice', stream);
    }

    const kept = ['open', 'closed-1', 'closed-2'].filter((runId) => recent.find(runId, 'alice'));
    expect(kept).toEqual(['open', 'closed-2']);
  });
});
