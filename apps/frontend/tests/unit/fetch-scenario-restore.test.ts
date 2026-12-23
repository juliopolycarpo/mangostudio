import { describe, expect, it } from 'bun:test';

import { createFetchScenario } from '../support/mocks/create-fetch-scenario';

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
