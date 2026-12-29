import { describe, expect, it } from 'bun:test';

import { describeKeyCheckFailure } from '../../../src/features/settings/connectors/lib/key-check-failure';
import { ApiError } from '../../../src/lib/utils';

const MESSAGES = {
  'key-rejected': 'rejected (HTTP {status})',
  'request-refused': 'refused (HTTP {status})',
  'provider-unavailable': 'unavailable',
};

describe('describeKeyCheckFailure', () => {
  it('translates a refused key with the status the provider answered', () => {
    const error = new ApiError({
      error: 'The provider rejected the API key.',
      code: 'VALIDATION',
      details: { reason: 'key-rejected', status: '401' },
    });

    expect(describeKeyCheckFailure(error, MESSAGES)).toBe('rejected (HTTP 401)');
  });

  it.each([
    { name: 'an error without a reason', error: new ApiError({ error: 'Name taken.' }) },
    { name: 'an unknown reason', error: new ApiError({ details: { reason: 'toString' } }) },
    { name: 'a failure that never reached the API', error: new Error('offline') },
  ])('leaves $name to the generic text', ({ error }) => {
    expect(describeKeyCheckFailure(error, MESSAGES)).toBeUndefined();
  });
});
