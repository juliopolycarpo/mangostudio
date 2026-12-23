/**
 * The contracts carry dates, titles and names as strings. Eden revives any of
 * them that reads as an ISO date into a `Date` unless told not to, which the
 * inferred types do not show.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { client } from '../../../src/lib/api-client';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

describe('api-client date-like strings', () => {
  const fetchScenario = createFetchScenario();
  beforeEach(() => fetchScenario.install());
  afterEach(() => fetchScenario.restore());

  it('leaves a title that reads as a date a string', async () => {
    fetchScenario.respondWithJson('GET', '/api/chats/chat-1', {
      body: { id: 'chat-1', title: '2026-12-23' },
    });

    const { data } = await client.api.chats({ id: 'chat-1' }).get();

    expect(data?.title).toBe('2026-12-23');
  });
});
