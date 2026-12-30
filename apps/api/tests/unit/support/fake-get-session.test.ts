import { describe, expect, it } from 'bun:test';

import { fakeGetSession } from '../../support/harness/fake-get-session';

describe('fakeGetSession', () => {
  const session = { user: { id: 'user-1' } };

  it('answers with the session alone by default', async () => {
    expect(await fakeGetSession(session)()).toBe(session);
  });

  it('answers with headers and the session when headers are asked for', async () => {
    expect(await fakeGetSession(session)({ returnHeaders: true })).toEqual({
      headers: expect.any(Headers),
      response: session,
    });
  });
});
