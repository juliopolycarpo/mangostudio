import { describe, expect, it } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';

import { operationRefusalResponse } from '../../../../src/modules/generation/http/operation-refusal-response';
import {
  OperationConflictError,
  OperationExpiredError,
} from '../../../../src/modules/operations/application/product-operation';

describe('operationRefusalResponse', () => {
  it.each([
    [new OperationExpiredError('gone'), 410, ERROR_CODES.OPERATION_EXPIRED],
    [new OperationConflictError('taken'), 409, ERROR_CODES.CONFLICT],
  ])('answers %p with status %d', (error, status, code) => {
    expect<unknown>(operationRefusalResponse(error)).toMatchObject({
      status,
      response: { error: error.message, code },
    });
  });

  it('leaves any other error to the caller', () => {
    expect(operationRefusalResponse(new Error('other'))).toBeUndefined();
  });
});
