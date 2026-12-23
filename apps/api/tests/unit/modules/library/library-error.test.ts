import { describe, expect, it } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';

import { EnvironmentUnavailableError } from '../../../../src/lib/environment-unavailable';
import { LibraryFeatureUnavailableError } from '../../../../src/modules/library/domain/library-feature-error';
import { LibraryRequestError } from '../../../../src/modules/library/domain/library-request-error';
import { handleLibraryRequestError } from '../../../../src/modules/library/http/library-error';

describe('handleLibraryRequestError', () => {
  it.each([
    { status: 400 as const, code: ERROR_CODES.VALIDATION },
    { status: 404 as const, code: ERROR_CODES.NOT_FOUND },
    { status: 409 as const, code: ERROR_CODES.CONFLICT },
    { status: 422 as const, code: ERROR_CODES.VALIDATION },
  ])('answers a $status refusal with $code', ({ status, code }) => {
    expect(handleLibraryRequestError(new LibraryRequestError(status, 'refused'))).toMatchObject({
      status,
      response: { error: 'refused', code },
    });
  });

  it('keeps the code a refusal names itself', () => {
    const error = new LibraryRequestError(422, 'refused', ERROR_CODES.LAST_COPY_UNACKNOWLEDGED);

    expect(handleLibraryRequestError(error)).toMatchObject({
      status: 422,
      response: { code: ERROR_CODES.LAST_COPY_UNACKNOWLEDGED },
    });
  });

  it('answers 422 for a machine without the library feature', () => {
    expect(
      handleLibraryRequestError(new LibraryFeatureUnavailableError('no library here'))
    ).toMatchObject({
      status: 422,
      response: { error: 'no library here', code: ERROR_CODES.VALIDATION },
    });
  });

  it.each([
    ['a connect refusal', new EnvironmentUnavailableError('unavailable', 'box is down')],
    ['an unexpected error', new Error('disk path')],
  ])('throws %s on to the global error handler', (_label, error) => {
    expect(() => handleLibraryRequestError(error)).toThrow(error);
  });
});
