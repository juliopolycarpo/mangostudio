import { describe, expect, it, spyOn } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';

import { ConnectorValidationError } from '../../../../src/modules/connectors/application/add-connector';
import {
  ConnectorNotFoundError,
  ConnectorOwnershipError,
} from '../../../../src/modules/connectors/application/connector-errors';
import { handleConnectorError } from '../../../../src/modules/connectors/http/connectors-routes';
import {
  ProviderKeyCheckError,
  UnsafeBaseUrlError,
} from '../../../../src/modules/connectors/infrastructure/provider-validation';
import { SecretStorageUnavailableError } from '../../../../src/services/secret-store';

describe('handleConnectorError', () => {
  it.each([
    { reason: 'key-rejected', vendorStatus: 401, status: 422, code: ERROR_CODES.VALIDATION },
    { reason: 'request-refused', vendorStatus: 404, status: 422, code: ERROR_CODES.VALIDATION },
    {
      reason: 'provider-unavailable',
      vendorStatus: undefined,
      status: 502,
      code: ERROR_CODES.PROVIDER_ERROR,
    },
  ] as const)(
    'answers $status for $reason and logs neither message nor cause text',
    ({ reason, vendorStatus, status, code }) => {
      const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const cause = new Error('Incorrect API key provided: sk-secret-value');
        const answer = handleConnectorError(
          new ProviderKeyCheckError('openai-compatible', reason, vendorStatus, { cause })
        );

        expect(answer.status).toBe(status);
        expect(answer.response).toMatchObject({
          code,
          details: { reason, ...(vendorStatus && { status: String(vendorStatus) }) },
        });
        expect(JSON.stringify([answer.response, warn.mock.calls])).not.toContain('sk-secret-value');
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('maps known connector errors to the expected API payloads', () => {
    const cases = [
      {
        error: new ConnectorValidationError('Missing API key', ERROR_CODES.VALIDATION, 400),
        expectedStatus: 400,
        expectedCode: ERROR_CODES.VALIDATION,
        expectedMessage: 'Missing API key',
      },
      {
        error: new ConnectorNotFoundError(),
        expectedStatus: 404,
        expectedCode: ERROR_CODES.NOT_FOUND,
        expectedMessage: 'Connector not found.',
      },
      {
        error: new ConnectorOwnershipError(),
        expectedStatus: 403,
        expectedCode: ERROR_CODES.OWNERSHIP,
        expectedMessage: 'Cannot delete a shared connector.',
      },
      {
        error: new UnsafeBaseUrlError('Invalid URL.'),
        expectedStatus: 422,
        expectedCode: ERROR_CODES.VALIDATION,
        expectedMessage: 'Invalid URL.',
      },
      {
        error: new SecretStorageUnavailableError('Keychain offline'),
        expectedStatus: 503,
        expectedCode: ERROR_CODES.PROVIDER_ERROR,
        expectedMessage: 'OS secret storage is unavailable on this machine.',
      },
    ] as const;

    for (const testCase of cases) {
      const answer = handleConnectorError(testCase.error);

      expect(answer.response).toEqual({
        error: testCase.expectedMessage,
        code: testCase.expectedCode,
      });
      expect(answer.status).toBe(testCase.expectedStatus);
    }
  });

  it('falls back to an internal error for unexpected failures', () => {
    const consoleSpy = spyOn(console, 'error').mockImplementation(() => undefined);

    const answer = handleConnectorError(new Error('Unexpected boom'));

    expect(answer.response).toEqual({
      error: 'Unexpected boom',
      code: ERROR_CODES.INTERNAL,
    });
    expect(answer.status).toBe(500);
    expect(consoleSpy).toHaveBeenCalled();

    consoleSpy.mockRestore();
  });
});
