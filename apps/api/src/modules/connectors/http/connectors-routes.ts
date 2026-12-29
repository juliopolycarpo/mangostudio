/**
 * Connector CRUD HTTP routes — thin adapter over the application layer.
 * Parse → call use case → respond. No business logic here.
 */

import type { ConnectorStatus } from '@mangostudio/shared/connectors';
import {
  AddConnectorBodySchema,
  UpdateConnectorModelsBodySchema,
} from '@mangostudio/shared/connectors';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { REALTIME_WRITER_ID_HEADER } from '@mangostudio/shared/realtime';
import { Elysia, status, t } from 'elysia';

import { apiErrorStatus } from '../../../lib/api-error-status';
import { requireAuth } from '../../../plugins/auth-middleware';
import { SecretStorageUnavailableError } from '../../../services/secret-store';
import { addConnector, ConnectorValidationError } from '../application/add-connector';
import { ChatGptUsageActionError } from '../application/chatgpt-usage';
import {
  ConnectorKeyNotRemovedError,
  ConnectorNotFoundError,
  ConnectorOwnershipError,
} from '../application/connector-errors';
import { listConnectors } from '../application/list-connectors';
import { removeConnector } from '../application/remove-connector';
import { updateConnectorModels } from '../application/update-connector-models';
import { ChatGptOAuthPortBusyError } from '../infrastructure/chatgpt/loopback-server';
import {
  ChatGptOAuthError,
  ChatGptReauthRequiredError,
} from '../infrastructure/chatgpt/oauth-client';
import { ProviderKeyCheckError, UnsafeBaseUrlError } from '../infrastructure/provider-validation';

/**
 * The provider's answer, never its text or our cause: both can repeat the key,
 * which is also why the log names only the kind of error.
 */
function providerKeyCheckFailure(error: ProviderKeyCheckError) {
  const { provider, reason, vendorStatus, cause } = error;
  console.warn(
    `[connectors] ${provider} key check failed: ${reason}, HTTP ${vendorStatus ?? 'none'}, ${
      cause instanceof Error ? cause.constructor.name : 'no error'
    }`
  );
  const details = {
    reason,
    ...(vendorStatus === undefined ? {} : { status: String(vendorStatus) }),
  };
  return reason === 'provider-unavailable'
    ? status(502, { error: error.message, code: ERROR_CODES.PROVIDER_ERROR, details })
    : status(422, { error: error.message, code: ERROR_CODES.VALIDATION, details });
}

/**
 * Maps a connector failure to its typed `status(code, body)` answer, so the body
 * lands in Eden's `error` channel on every connector route.
 */
export function handleConnectorError(error: unknown) {
  if (error instanceof ConnectorValidationError) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  if (error instanceof ConnectorNotFoundError) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  if (error instanceof ConnectorKeyNotRemovedError) {
    console.error('[connectors] Failed to remove a connector key:', error.cause);
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  if (error instanceof ConnectorOwnershipError) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  if (
    error instanceof ChatGptOAuthPortBusyError ||
    error instanceof ChatGptOAuthError ||
    error instanceof ChatGptReauthRequiredError ||
    error instanceof ChatGptUsageActionError
  ) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  if (error instanceof UnsafeBaseUrlError) {
    return status(422, { error: error.message, code: ERROR_CODES.VALIDATION });
  }

  if (error instanceof ProviderKeyCheckError) {
    return providerKeyCheckFailure(error);
  }

  if (error instanceof SecretStorageUnavailableError) {
    return status(503, {
      error: 'OS secret storage is unavailable on this machine.',
      code: ERROR_CODES.PROVIDER_ERROR,
    });
  }

  console.error('[connectors] Unexpected error:', error);
  return status(500, {
    error: error instanceof Error ? error.message : 'Unexpected connector error.',
    code: ERROR_CODES.INTERNAL,
  });
}

export const connectorRoutes = new Elysia()
  .use(requireAuth)

  // Migrated from ESLint
  .get('/connectors', async ({ user }): Promise<ConnectorStatus> => {
    return listConnectors(user?.id ?? '');
  })

  .post('/connectors', { body: AddConnectorBodySchema }, async ({ body, headers, user }) => {
    try {
      return await addConnector(user?.id ?? '', body, headers[REALTIME_WRITER_ID_HEADER]);
    } catch (error) {
      return handleConnectorError(error);
    }
  })

  .delete(
    '/connectors/:id',
    { params: t.Object({ id: t.String() }) },
    async ({ headers, params, user }) => {
      try {
        const secretsLeft = await removeConnector(
          user?.id ?? '',
          params.id,
          headers[REALTIME_WRITER_ID_HEADER]
        );
        return { success: true as const, ...(secretsLeft && { secretsLeft }) };
      } catch (error) {
        return handleConnectorError(error);
      }
    }
  )

  .patch(
    '/connectors/:id/models',
    {
      params: t.Object({ id: t.String() }),
      body: UpdateConnectorModelsBodySchema,
    },
    async ({ params, body, headers, user }) => {
      try {
        await updateConnectorModels(
          user?.id ?? '',
          params.id,
          body,
          headers[REALTIME_WRITER_ID_HEADER]
        );
        return { success: true as const };
      } catch (error) {
        return handleConnectorError(error);
      }
    }
  );
