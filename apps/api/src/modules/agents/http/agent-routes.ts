import type { AgentProfileListResponse } from '@mangostudio/shared/agents';
import {
  AgentMarkdownPreviewBodySchema,
  AgentProfileUpsertBodySchema,
  CreateAgentProfileBodySchema,
} from '@mangostudio/shared/agents';
import { Elysia, t } from 'elysia';

import { getDb } from '../../../db/database';
import { apiErrorStatus } from '../../../lib/api-error-status';
import { environmentUnavailableResponse } from '../../../lib/environment-unavailable';
import { requireAuth } from '../../../plugins/auth-middleware';
import {
  createAgentProfile,
  deleteAgentProfile,
  getEditableAgentProfile,
  listAgentProfiles,
  previewAgentProfileMarkdown,
  updateAgentProfile,
} from '../application/agent-settings-service';
import { AgentSettingsError } from '../domain/agent-profile';

function handleAgentSettingsError(
  error: unknown,
  set: { headers?: Record<string, string | number | string[]> }
) {
  if (error instanceof AgentSettingsError) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  // The global handler answers this too, but its statuses do not reach the types
  // of the settings routes: without this arm Eden loses the 503.
  const unavailable = environmentUnavailableResponse(error, set);
  if (unavailable) return unavailable;

  throw error;
}

export const agentRoutes = new Elysia()
  .use(requireAuth)

  // Migrated from ESLint
  .get('/agents', async ({ user }): Promise<AgentProfileListResponse> => {
    return listAgentProfiles(getDb(), user?.id ?? '');
  })

  .get(
    '/agents/:agentId',
    {
      params: t.Object({ agentId: t.String() }),
    },
    async ({ params, set, user }) => {
      try {
        return await getEditableAgentProfile(getDb(), user?.id ?? '', params.agentId);
      } catch (error) {
        return handleAgentSettingsError(error, set);
      }
    }
  )

  .put(
    '/agents/:agentId',
    {
      params: t.Object({ agentId: t.String() }),
      body: AgentProfileUpsertBodySchema,
    },
    async ({ body, params, set, user }) => {
      try {
        return await updateAgentProfile(getDb(), user?.id ?? '', params.agentId, body);
      } catch (error) {
        return handleAgentSettingsError(error, set);
      }
    }
  )

  .post(
    '/agents',
    {
      body: CreateAgentProfileBodySchema,
    },
    ({ body, set }) => {
      try {
        return createAgentProfile(body);
      } catch (error) {
        return handleAgentSettingsError(error, set);
      }
    }
  )

  .delete(
    '/agents/:agentId',
    {
      params: t.Object({ agentId: t.String() }),
    },
    ({ params, set }) => {
      try {
        return deleteAgentProfile(params.agentId);
      } catch (error) {
        return handleAgentSettingsError(error, set);
      }
    }
  )

  .post(
    '/agents/preview',
    {
      body: AgentMarkdownPreviewBodySchema,
    },
    ({ body, set }) => {
      try {
        return previewAgentProfileMarkdown(body.markdown, body.id);
      } catch (error) {
        return handleAgentSettingsError(error, set);
      }
    }
  );
