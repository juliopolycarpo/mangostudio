import { describe, expect, it } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';

import { EnvironmentUnavailableError } from '../../../../src/lib/environment-unavailable';
import { LibraryRequestError } from '../../../../src/modules/library/domain/library-request-error';
import { handleLibraryRequestError } from '../../../../src/modules/library/http/library-error';

const UNEXPECTED = 'Unexpected library removal error.';

describe('handleLibraryRequestError', () => {
  it.each([
    { status: 400 as const, code: ERROR_CODES.VALIDATION },
    { status: 404 as const, code: ERROR_CODES.NOT_FOUND },
    { status: 409 as const, code: ERROR_CODES.CONFLICT },
    { status: 422 as const, code: ERROR_CODES.VALIDATION },
  ])('answers a $status refusal with $code', ({ status, code }) => {
    expect(
      handleLibraryRequestError(new LibraryRequestError(status, 'refused'), {}, UNEXPECTED)
    ).toMatchObject({ status, response: { error: 'refused', code } });
  });

  it('keeps the code a refusal names itself', () => {
    const error = new LibraryRequestError(422, 'refused', ERROR_CODES.LAST_COPY_UNACKNOWLEDGED);

    expect(handleLibraryRequestError(error, {}, UNEXPECTED)).toMatchObject({
      status: 422,
      response: { code: ERROR_CODES.LAST_COPY_UNACKNOWLEDGED },
    });
  });

  it('leaves other failures to the shared library mapping', () => {
    expect(
      handleLibraryRequestError(
        new EnvironmentUnavailableError('unavailable', 'box is down'),
        {},
        UNEXPECTED
      )
    ).toMatchObject({ status: 503 });
    expect(handleLibraryRequestError(new Error('disk path'), {}, UNEXPECTED)).toMatchObject({
      status: 500,
      response: { error: UNEXPECTED, code: ERROR_CODES.INTERNAL },
    });
  });
});
