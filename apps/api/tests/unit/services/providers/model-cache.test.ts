import { describe, expect, it } from 'bun:test';

import {
  IncompleteModelListError,
  listModelsFromSources,
  MODEL_LIST_RETRY_MS,
  withModelCache,
} from '../../../../src/services/providers/core/model-cache';
import { ProviderApiKeyMissingError } from '../../../../src/services/providers/core/secret-service';
import type { ModelInfo } from '../../../../src/services/providers/types';

interface HeldModel {
  modelId: string;
}

/** Named fake: every call parks on its own deferred, released by index. */
function createHeldLoader() {
  const releases: Array<(models: HeldModel[]) => void> = [];
  const load = (_userId: string): Promise<HeldModel[]> =>
    new Promise<HeldModel[]>((resolve) => {
      releases.push(resolve);
    });
  return {
    load,
    calls: () => releases.length,
    release: (index: number, models: HeldModel[]) => releases[index]?.(models),
  };
}

function expectCount(label: string, expected: number, received: number): void {
  if (expected === received) return;
  throw new Error(`expected ${label}: ${expected} | received: ${received}`);
}

describe('withModelCache', () => {
  it('invalidates a cached user entry and refetches models', async () => {
    let calls = 0;

    const cachedFetch = withModelCache(
      (userId: string) => {
        calls += 1;
        return Promise.resolve([{ modelId: `${userId}-${calls}` }]);
      },
      { ttl: 60_000, fallback: [] }
    );

    const first = await cachedFetch('user-1');
    const second = await cachedFetch('user-1');

    expect(first).toEqual([{ modelId: 'user-1-1' }]);
    expect(second).toEqual(first);
    expect(calls).toBe(1);

    cachedFetch.invalidate('user-1');

    const refreshed = await cachedFetch('user-1');

    expect(refreshed).toEqual([{ modelId: 'user-1-2' }]);
    expect(calls).toBe(2);
  });

  it('returns the fallback when the first fetch fails', async () => {
    const fallback = [{ modelId: 'fallback-model' }];

    const cachedFetch = withModelCache(() => Promise.reject(new Error('model discovery failed')), {
      ttl: 60_000,
      fallback,
    });

    const models = await cachedFetch('user-1');

    expect(models).toEqual(fallback);
  });

  it('returns stale cached models when a refresh fails after ttl expiry', async () => {
    let now = 0;
    let shouldFail = false;

    const cachedFetch = withModelCache(
      () => {
        if (shouldFail) {
          return Promise.reject(new Error('refresh failed'));
        }

        return Promise.resolve([{ modelId: 'cached-model' }]);
      },
      {
        ttl: 10,
        fallback: [{ modelId: 'fallback-model' }],
        now: () => now,
      }
    );

    expect(await cachedFetch('user-1')).toEqual([{ modelId: 'cached-model' }]);

    now = 11;
    shouldFail = true;

    expect(await cachedFetch('user-1')).toEqual([{ modelId: 'cached-model' }]);
  });

  it('does not let a loader started before invalidate repopulate the cache', async () => {
    const held = createHeldLoader();
    const cachedFetch = withModelCache(held.load, { ttl: 60_000, fallback: [] });

    const startedBefore = cachedFetch('user-1');
    cachedFetch.invalidate('user-1');
    held.release(0, [{ modelId: 'old' }]);

    // The already-started caller still receives its own answer.
    expect(await startedBefore).toEqual([{ modelId: 'old' }]);

    const afterInvalidation = cachedFetch('user-1');
    expectCount('loader calls after invalidation', 2, held.calls());
    held.release(1, [{ modelId: 'new' }]);
    expect(await afterInvalidation).toEqual([{ modelId: 'new' }]);
  });

  it('does not let a full invalidate() cache a loader that was in flight', async () => {
    const held = createHeldLoader();
    const cachedFetch = withModelCache(held.load, { ttl: 60_000, fallback: [] });

    const startedBefore = cachedFetch('user-1');
    cachedFetch.invalidate();
    held.release(0, [{ modelId: 'old' }]);
    await startedBefore;

    const afterInvalidation = cachedFetch('user-1');
    expectCount('loader calls after invalidation', 2, held.calls());
    held.release(1, [{ modelId: 'new' }]);
    expect(await afterInvalidation).toEqual([{ modelId: 'new' }]);
  });

  it('keeps the replacement loader joinable when an invalidated loader settles', async () => {
    const held = createHeldLoader();
    const cachedFetch = withModelCache(held.load, { ttl: 60_000, fallback: [] });

    const invalidated = cachedFetch('user-1');
    cachedFetch.invalidate('user-1');
    const replacement = cachedFetch('user-1');
    expectCount('loader calls before the old loader settles', 2, held.calls());

    held.release(0, [{ modelId: 'old' }]);
    await invalidated;

    const joiner = cachedFetch('user-1');
    expectCount('third-loader calls', 0, held.calls() - 2);

    held.release(1, [{ modelId: 'new' }]);
    expect(await replacement).toEqual([{ modelId: 'new' }]);
    expect(await joiner).toEqual([{ modelId: 'new' }]);
  });

  it('does not let an invalidated loader write after its replacement already settled', async () => {
    const held = createHeldLoader();
    const cachedFetch = withModelCache(held.load, { ttl: 60_000, fallback: [] });

    const invalidated = cachedFetch('user-1');
    cachedFetch.invalidate('user-1');
    const replacement = cachedFetch('user-1');

    // The replacement settles first and caches; its in-flight entry is gone.
    held.release(1, [{ modelId: 'new' }]);
    expect(await replacement).toEqual([{ modelId: 'new' }]);

    // The old loader now settles with no in-flight entry left to compare against.
    held.release(0, [{ modelId: 'old' }]);
    expect(await invalidated).toEqual([{ modelId: 'old' }]);

    expect(await cachedFetch('user-1')).toEqual([{ modelId: 'new' }]);
    expectCount('loader calls after both loaders settled', 2, held.calls());
  });
});

describe('withModelCache after a failed listing', () => {
  /** Named fake: each load runs the next scripted outcome, and the clock is moved by hand. */
  function createScriptedCache(...outcomes: Array<() => HeldModel[]>) {
    let clock = 0;
    let loads = 0;
    const list = withModelCache(
      () => {
        const outcome = outcomes[loads];
        loads += 1;
        if (!outcome)
          throw new Error(`expected at most ${outcomes.length} loads | received: ${loads}`);
        return Promise.resolve().then(outcome);
      },
      { ttl: 3_600_000, fallback: [{ modelId: 'fallback' }], now: () => clock }
    );
    return {
      list,
      loads: () => loads,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  const fail = (error: Error) => (): never => {
    throw error;
  };

  it('serves the fallback for 30 seconds, then lists again', async () => {
    const cache = createScriptedCache(fail(new Error('offline')), () => [{ modelId: 'listed' }]);

    expect(await cache.list('user-1')).toEqual([{ modelId: 'fallback' }]);
    expect(cache.list.isIncomplete('user-1')).toBe(true);

    cache.advance(29_999);
    expect(await cache.list('user-1')).toEqual([{ modelId: 'fallback' }]);
    expectCount('loads inside the retry interval', 1, cache.loads());

    cache.advance(1);
    expect(await cache.list('user-1')).toEqual([{ modelId: 'listed' }]);
    expect(cache.list.isIncomplete('user-1')).toBe(false);
  });

  it('adds the models of a source that failed from the last complete list', async () => {
    const cache = createScriptedCache(
      () => [{ modelId: 'a' }, { modelId: 'b' }],
      fail(new IncompleteModelListError([{ modelId: 'a' }, { modelId: 'a-new' }]))
    );
    await cache.list('user-1');
    cache.advance(3_600_000);

    expect(await cache.list('user-1')).toEqual([
      { modelId: 'a' },
      { modelId: 'a-new' },
      { modelId: 'b' },
    ]);
    expect(cache.list.isIncomplete('user-1')).toBe(true);
  });

  it('does not count a missing key as a failed listing', async () => {
    const cache = createScriptedCache(fail(new ProviderApiKeyMissingError('anthropic')));

    expect(await cache.list('user-1')).toEqual([{ modelId: 'fallback' }]);
    expect(cache.list.isIncomplete('user-1')).toBe(false);
  });
});

describe('listModelsFromSources', () => {
  const model = (modelId: string, description?: string): ModelInfo => ({
    modelId,
    displayName: modelId,
    provider: 'openai-compatible',
    description,
    capabilities: { text: true, image: false, streaming: true },
  });

  const source = (id: string) => ({ id, connectorIds: [`${id}-connector`] });
  const listedBy = (info: ModelInfo, ...ids: string[]): ModelInfo => ({
    ...info,
    connectorIds: ids.map((id) => `${id}-connector`),
  });

  it('sorts by name, keeps the first source of a repeated id and names both', async () => {
    const lists: Record<string, ModelInfo[]> = {
      one: [model('shared', 'one'), model('alpha')],
      two: [model('shared', 'two')],
    };

    expect(
      await listModelsFromSources(
        { sources: [source('one'), source('two')] },
        ({ id }) => Promise.resolve(lists[id] ?? []),
        () => []
      )
    ).toEqual([listedBy(model('alpha'), 'one'), listedBy(model('shared', 'one'), 'one', 'two')]);
  });

  it('keeps a failed connector on a model that another one still lists', async () => {
    const bothSources = [source('one'), source('two')];
    let secondFails = false;
    let time = 0;
    const list = withModelCache(
      () =>
        listModelsFromSources(
          { sources: bothSources },
          ({ id }) =>
            id === 'two' && secondFails
              ? Promise.reject(new Error('down'))
              : Promise.resolve([model('shared')]),
          () => []
        ),
      { ttl: 10, fallback: [], now: () => time }
    );

    await list('user-1');
    secondFails = true;
    time = 11;

    expect(await list('user-1')).toEqual([listedBy(model('shared'), 'one', 'two')]);
  });

  it('keeps the earlier models of an unread connector and reads again soon', async () => {
    let unread = false;
    let time = 0;
    const list = withModelCache(
      () =>
        listModelsFromSources(
          {
            sources: unread ? [source('one')] : [source('one'), source('two')],
            unreadConnectorIds: unread ? ['two-connector'] : [],
          },
          ({ id }) => Promise.resolve([model('shared'), model(`of-${id}`)]),
          () => []
        ),
      { ttl: 100_000, fallback: [], now: () => time }
    );

    await list('user-1');
    unread = true;
    time = 100_001;

    expect(await list('user-1')).toEqual([
      listedBy(model('of-one'), 'one'),
      listedBy(model('shared'), 'one', 'two'),
      listedBy(model('of-two'), 'two'),
    ]);
    expect(list.isIncomplete('user-1')).toBe(true);
    unread = false;
    time += MODEL_LIST_RETRY_MS;
    await list('user-1');
    expect(list.isIncomplete('user-1')).toBe(false);
  });

  it('keeps what a revoked key had listed and does not ask with it again soon', async () => {
    let revoked = false;
    let time = 0;
    let asked = 0;
    const list = withModelCache(
      () =>
        listModelsFromSources(
          { sources: [source('one'), source('two')] },
          ({ id }) => {
            if (id === 'one') return Promise.resolve([model('alpha')]);
            asked += 1;
            return revoked
              ? Promise.reject(Object.assign(new Error('Incorrect API key'), { status: 401 }))
              : Promise.resolve([model('beta')]);
          },
          () => []
        ),
      { ttl: 100_000, fallback: [], now: () => time }
    );

    await list('user-1');
    revoked = true;
    time = 100_001;

    expect((await list('user-1')).map(({ modelId }) => modelId)).toEqual(['alpha', 'beta']);
    expect(list.isIncomplete('user-1')).toBe(false);
    time += MODEL_LIST_RETRY_MS;
    await list('user-1');
    expect(asked).toBe(2);
    time += 100_000;
    await list('user-1');
    expect(asked).toBe(3);
  });

  it('asks every source at once and reports what the failed one stands in for', async () => {
    const asked: string[] = [];
    let hangingTimedOut: (error: Error) => void = () => undefined;

    const listing = listModelsFromSources(
      { sources: [source('hanging'), source('healthy')] },
      ({ id }) => {
        asked.push(id);
        return id === 'healthy'
          ? Promise.resolve([model('healthy')])
          : new Promise<ModelInfo[]>((_resolve, reject) => {
              hangingTimedOut = reject;
            });
      },
      ({ id }, error) => [model(`${id}: ${(error as Error).message}`)]
    );

    expect(asked).toEqual(['hanging', 'healthy']);
    hangingTimedOut(new Error('timed out'));

    const error = await listing.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(IncompleteModelListError);
    expect((error as IncompleteModelListError).models).toEqual([
      listedBy(model('hanging: timed out'), 'hanging'),
      listedBy(model('healthy'), 'healthy'),
    ]);
    expect((error as IncompleteModelListError).failedConnectorIds).toEqual(['hanging-connector']);
  });
});
