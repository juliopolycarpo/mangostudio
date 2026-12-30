import type { AgentProfileListResponse } from '@mangostudio/shared/agents';
import {
  AgentMarkdownPreviewBodySchema,
  AgentProfileUpsertBodySchema,
  AgentProfileValidationError,
  CreateAgentProfileBodySchema,
} from '@mangostudio/shared/agents';
import {
  REALTIME_WRITER_ID_HEADER,
  RevisionedWriteHeadersSchema,
} from '@mangostudio/shared/realtime';
import { Elysia, t } from 'elysia';

import { getDb } from '../../../db/database';
import { apiErrorStatus } from '../../../lib/api-error-status';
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

function handleAgentSettingsError(error: unknown) {
  if (error instanceof AgentProfileValidationError) {
    return apiErrorStatus(422, { error: error.message, code: 'VALIDATION' });
  }
  if (error instanceof AgentSettingsError) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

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
    async ({ params, user }) => {
      try {
        return await getEditableAgentProfile(getDb(), user?.id ?? '', params.agentId);
      } catch (error) {
        return handleAgentSettingsError(error);
      }
    }
  )

  .put(
    '/agents/:agentId',
    {
      params: t.Object({ agentId: t.String() }),
      body: AgentProfileUpsertBodySchema,
      headers: RevisionedWriteHeadersSchema,
    },
    async ({ body, headers, params, user }) => {
      try {
        return await updateAgentProfile(getDb(), user?.id ?? '', params.agentId, body, {
          expectedRevision: headers['if-match'],
          writerId: headers[REALTIME_WRITER_ID_HEADER],
        });
      } catch (error) {
        return handleAgentSettingsError(error);
      }
    }
  )

  .post(
    '/agents',
    {
      body: CreateAgentProfileBodySchema,
      headers: RevisionedWriteHeadersSchema,
    },
    ({ body, headers, user }) => {
      try {
        return createAgentProfile(user?.id ?? '', body, headers[REALTIME_WRITER_ID_HEADER]);
      } catch (error) {
        return handleAgentSettingsError(error);
      }
    }
  )

  .delete(
    '/agents/:agentId',
    {
      params: t.Object({ agentId: t.String() }),
      headers: RevisionedWriteHeadersSchema,
    },
    ({ headers, params, user }) => {
      try {
        return deleteAgentProfile(
          user?.id ?? '',
          params.agentId,
          headers[REALTIME_WRITER_ID_HEADER]
        );
      } catch (error) {
        return handleAgentSettingsError(error);
      }
    }
  )

  .post(
    '/agents/preview',
    {
      body: AgentMarkdownPreviewBodySchema,
    },
    ({ body }) => {
      try {
        return previewAgentProfileMarkdown(body.markdown, body.id);
      } catch (error) {
        return handleAgentSettingsError(error);
      }
    }
  );
