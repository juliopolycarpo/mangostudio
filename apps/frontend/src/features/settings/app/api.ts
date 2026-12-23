import type { AppSettingsPutBody, AppSettingsResponse } from '@mangostudio/shared/app-settings';

import { client } from '@/lib/api-client';
import { tabWriterHeaders } from '@/lib/realtime/writer-id';
import { unwrapApi } from '@/lib/utils';

/**
 * Send a settings patch with its snapshot revision and return confirmed metadata.
 *
 * Takes a patch, not a snapshot: the endpoint merges what it receives over
 * what it stores, so each caller sends the fields it actually edits and two
 * surfaces writing different settings stop overwriting one another.
 *
 * @example
 * await updateAppSettings({ globalImageQuality: '1K' }, snapshot.revision);
 */
export function updateAppSettings(
  patch: AppSettingsPutBody,
  revision?: string
): Promise<AppSettingsResponse> {
  return unwrapApi(
    client.api.settings.app.put(patch, {
      // The writer id lets this tab recognise the realtime echo of this very write.
      headers: {
        ...tabWriterHeaders(),
        ...(revision === undefined ? {} : { 'if-match': revision }),
      },
    })
  );
}
