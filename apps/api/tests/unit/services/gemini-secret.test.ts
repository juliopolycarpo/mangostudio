import { describe, expect, it } from 'bun:test';

import { validateGeminiApiKey } from '../../../src/services/providers/gemini/secret';

/** Answers every validation request with `status`, recording what was sent. */
function fakeGeminiValidationFetch(status: number) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  return {
    requests,
    fetchImpl: (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: input instanceof Request ? input.url : String(input), init });
      return Promise.resolve(new Response('{}', { status }));
    },
  };
}

describe('validateGeminiApiKey', () => {
  it('sends the candidate key in the header with an abort signal', async () => {
    const { requests, fetchImpl } = fakeGeminiValidationFetch(200);

    await validateGeminiApiKey('valid-key-1234', fetchImpl);

    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]?.url ?? '').hostname).toBe('generativelanguage.googleapis.com');
    expect(requests[0]?.url).not.toContain('valid-key-1234');
    expect(requests[0]?.init?.headers).toEqual({ 'x-goog-api-key': 'valid-key-1234' });
    expect(requests[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([400, 401, 403])('rejects the key when Gemini answers %d', async (status) => {
    const { fetchImpl } = fakeGeminiValidationFetch(status);

    await expect(validateGeminiApiKey('bad-key-0000', fetchImpl)).rejects.toMatchObject({
      reason: 'key-rejected',
      vendorStatus: status,
    });
  });

  it('reports an outage, not a bad key, when Gemini answers 503', async () => {
    const { fetchImpl } = fakeGeminiValidationFetch(503);

    await expect(validateGeminiApiKey('some-key-1234', fetchImpl)).rejects.toMatchObject({
      reason: 'provider-unavailable',
      vendorStatus: 503,
    });
  });

  it('keeps the network error as the cause when Gemini cannot be reached', async () => {
    const validation = validateGeminiApiKey('some-key-1234', () =>
      Promise.reject(new Error('fake network failure'))
    );

    await expect(validation).rejects.toMatchObject({
      reason: 'provider-unavailable',
      cause: new Error('fake network failure'),
    });
  });
});
