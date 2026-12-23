/**
 * Gemini-specific backward-compatible alias routes.
 * Delegates to the generic connector use cases for legacy API consumers.
 */

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import type { ConnectorStatus } from '@mangostudio/shared/connectors';
import {
  AddConnectorBodySchema,
  UpdateConnectorModelsBodySchema,
} from '@mangostudio/shared/connectors';
import { Elysia, t } from 'elysia';

import { requireAuth } from '../../../plugins/auth-middleware';
import { getUnifiedModelCatalog } from '../../../services/providers/catalog';
import { addConnector } from '../application/add-connector';
import { ConnectorNotFoundError } from '../application/connector-errors';
import { listConnectors } from '../application/list-connectors';
import { removeConnector } from '../application/remove-connector';
import { updateConnectorModels } from '../application/update-connector-models';
import { getSecretMetadataById } from '../infrastructure/connector-repository';
import { handleConnectorError } from './connectors-routes';

/**
 * Tells whether `id` exists for the user, and refuses another provider's
 * connector: these routes take any id, but only own Gemini ones.
 */
async function geminiConnectorExists(userId: string, id: string): Promise<boolean> {
  const connector = await getSecretMetadataById(id, userId);
  if (!connector) return false;
  if (connector.provider !== 'gemini') throw new ConnectorNotFoundError();
  return true;
}

export const geminiAliasRoutes = new Elysia()
  .use(requireAuth)

  // Migrated from ESLint
  .get('/secrets/gemini', async ({ user }): Promise<ConnectorStatus> => {
    return listConnectors(user?.id ?? '', 'gemini');
  })

  // Migrated from ESLint
  .get('/models/gemini', async ({ user }): Promise<ModelCatalogResponse> => {
    return getUnifiedModelCatalog(user?.id ?? '');
  })

  .post('/connectors/gemini', { body: AddConnectorBodySchema }, async ({ body, user }) => {
    try {
      return await addConnector(user?.id ?? '', { ...body, provider: 'gemini' });
    } catch (error) {
      return handleConnectorError(error);
    }
  })

  .delete(
    '/connectors/gemini/:id',
    { params: t.Object({ id: t.String() }) },
    async ({ params, user }) => {
      try {
        const userId = user?.id ?? '';
        // Deleting an unknown id has always succeeded on this alias, unlike on
        // the generic route.
        if (await geminiConnectorExists(userId, params.id)) {
          await removeConnector(userId, params.id);
        }
        return { success: true as const };
      } catch (error) {
        return handleConnectorError(error);
      }
    }
  )

  .put(
    '/connectors/gemini/:id/models',
    {
      params: t.Object({ id: t.String() }),
      body: UpdateConnectorModelsBodySchema,
    },
    async ({ params, body, user }) => {
      try {
        const userId = user?.id ?? '';
        if (!(await geminiConnectorExists(userId, params.id))) throw new ConnectorNotFoundError();
        await updateConnectorModels(userId, params.id, body.enabledModels);
        return { success: true as const };
      } catch (error) {
        return handleConnectorError(error);
      }
    }
  );
