/**
 * Tool settings API mutation functions.
 */

import type {
  ToolSettingsDescriptor,
  UpdateToolSettingsBody,
} from '@mangostudio/shared/tool-settings';

import { client } from '@/lib/api-client';
import { keepaliveFor } from '@/lib/page-leave';
import { unwrapApi } from '@/lib/utils';

export function updateToolSetting(
  toolName: string,
  body: UpdateToolSettingsBody
): Promise<ToolSettingsDescriptor> {
  return unwrapApi(
    client.api.settings.tools({ toolName }).put(body, { fetch: keepaliveFor(body) })
  );
}
