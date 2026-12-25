/**
 * Provider settings API mutation functions.
 */

import type {
  ProviderSettingsDescriptor,
  UpdateProviderRuntimeSettingsBody,
} from '@mangostudio/shared/provider-settings';

import { client } from '@/lib/api-client';
import { keepaliveFor } from '@/lib/page-leave';
import { unwrapApi } from '@/lib/utils';

export function updateProviderSettings(
  provider: string,
  body: UpdateProviderRuntimeSettingsBody
): Promise<ProviderSettingsDescriptor> {
  return unwrapApi(
    client.api.settings.providers({ provider }).put(body, { fetch: keepaliveFor(body) })
  );
}
