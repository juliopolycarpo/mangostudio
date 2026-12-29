import { ERROR_CODES } from '@mangostudio/shared/errors';

import { apiErrorStatus } from '../../../lib/api-error-status';
import {
  OperationConflictError,
  OperationExpiredError,
} from '../../operations/application/product-operation';

/**
 * The refusal a failed operation claim answers with: 410 for an expired
 * operation id, 409 for one that conflicts. `undefined` for any other error,
 * which the caller rethrows.
 */
export function operationRefusalResponse(error: unknown) {
  if (error instanceof OperationExpiredError) {
    return apiErrorStatus(410, { error: error.message, code: ERROR_CODES.OPERATION_EXPIRED });
  }
  if (error instanceof OperationConflictError) {
    return apiErrorStatus(409, { error: error.message, code: ERROR_CODES.CONFLICT });
  }
  return undefined;
}
