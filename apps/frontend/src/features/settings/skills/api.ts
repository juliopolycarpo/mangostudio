/**
 * Skill settings API mutation functions.
 */

import type { SkillDescriptor, UpdateSkillSettingsBody } from '@mangostudio/shared/skills';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function updateSkillSetting(
  skillKey: string,
  body: UpdateSkillSettingsBody
): Promise<SkillDescriptor> {
  return unwrapApi(client.api.skills({ skillKey }).put(body));
}

export async function rescanLibrary(): Promise<void> {
  await unwrapApi(
    client.api.library.rescan.post(undefined, {
      query: { force: 'true' },
    })
  );
}
