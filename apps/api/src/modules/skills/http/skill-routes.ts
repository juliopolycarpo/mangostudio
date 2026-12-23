import { UpdateSkillSettingsBodySchema } from '@mangostudio/shared/skills';
import { Elysia, t } from 'elysia';

import { getDb } from '../../../db/database';
import { apiErrorStatus } from '../../../lib/api-error-status';
import { requireAuth } from '../../../plugins/auth-middleware';
import { listSkillSettings, updateSkillSetting } from '../application/skill-settings-service';
import { SkillError } from '../domain/skill';

function handleSkillSettingsError(error: unknown) {
  if (error instanceof SkillError) {
    return apiErrorStatus(error.status, { error: error.message, code: error.code });
  }

  throw error;
}

export const skillRoutes = new Elysia()
  .use(requireAuth)

  .get('/skills', async ({ user }) => {
    try {
      return await listSkillSettings(getDb(), user?.id ?? '');
    } catch (error) {
      return handleSkillSettingsError(error);
    }
  })

  .put(
    '/skills/:skillKey',
    {
      params: t.Object({ skillKey: t.String() }),
      body: UpdateSkillSettingsBodySchema,
    },
    async ({ body, params, user }) => {
      try {
        return await updateSkillSetting(getDb(), user?.id ?? '', params.skillKey, body);
      } catch (error) {
        return handleSkillSettingsError(error);
      }
    }
  );
