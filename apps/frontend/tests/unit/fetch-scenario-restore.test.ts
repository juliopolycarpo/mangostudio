import { afterEach, describe, expect, it } from 'bun:test';

import { createFetchScenario, installFetchScenario } from '../support/mocks/create-fetch-scenario';

describe('createFetchScenario restore', () => {
  it('drops an implementation one test swapped in, so the next test is answered by its own responses', async () => {
    const scenario = createFetchScenario().install();
    scenario.fetchMock.mockImplementation(() => Promise.resolve(Response.json('swapped')));
    expect(await (await fetch('/api/probe')).json()).toBe('swapped');

    scenario.restore();
    scenario.respondWithJson('GET', '/api/probe', { body: 'registered' }).install();

    expect(
      await (await fetch('/api/probe')).json(),
      '(fetch scenario): expected the registered response after restore() | received the swapped one'
    ).toBe('registered');
    expect(scenario.fetchMock.mock.calls).toHaveLength(1);
    scenario.restore();
  });
});

describe('installFetchScenario', () => {
  const fetchBeforeScenario = globalThis.fetch;
  const scenario = installFetchScenario();

  // Registered after the hook's own afterEach, so it sees the restored fetch.
  // The checks live here, not in a second test: `--randomize` may run that first.
  afterEach(async () => {
    expect(
      globalThis.fetch,
      '(fetch scenario): expected the previous fetch back after the test'
    ).toBe(fetchBeforeScenario);
    expect(scenario.fetchMock.mock.calls).toHaveLength(0);

    scenario.install();
    const forgotten = await fetch('/api/probe').catch((error: unknown) => error);
    scenario.restore();
    expect(forgotten).toBeInstanceOf(Error);
    expect((forgotten as Error).message).toBe('[fetch-scenario] Unhandled request: GET /api/probe');
  });

  it('answers without an install call, then puts fetch back and forgets its responses', async () => {
    scenario.respondWithJson('GET', '/api/probe', { body: 'registered' });

    expect(await (await fetch('/api/probe')).json()).toBe('registered');
    expect(scenario.fetchMock.mock.calls).toHaveLength(1);
  });
});
