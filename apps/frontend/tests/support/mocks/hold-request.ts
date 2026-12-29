import type { createFetchScenario } from './create-fetch-scenario';

/**
 * Keeps the answer to one request back until `release()`, to see what the page
 * does while a write is in flight. Call it after the scenario has its responses;
 * the scenario's `restore` takes it away.
 *
 * @example
 * const held = holdRequest(scenario, 'POST', '/api/git/stash');
 * await user.click(save);
 * expect(cancel).toBeDisabled();
 * held.release();
 */
export function holdRequest(
  scenario: ReturnType<typeof createFetchScenario>,
  method: string,
  pathname: string
) {
  const answer = scenario.fetchMock.getMockImplementation();
  if (!answer) throw new Error(`holdRequest: expected an installed scenario for ${pathname}`);
  const gate = Promise.withResolvers<undefined>();
  scenario.fetchMock.mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const address =
      input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const url = new URL(address, 'http://localhost');
    const sent = init?.method ?? request?.method ?? 'GET';
    if (sent.toUpperCase() === method && url.pathname === pathname) await gate.promise;
    return answer(input, init);
  });
  return { release: () => gate.resolve(undefined) };
}
