import type {
  ToolIdentityUpdate,
  ToolIdentityUpdateResponse,
} from '@mangostudio/shared/tool-identity';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function updateToolIdentity(
  subjectKey: string,
  body: ToolIdentityUpdate
): Promise<ToolIdentityUpdateResponse> {
  return unwrapApi(client.api['tool-identities']({ subjectKey }).put(body));
}

export async function resetToolIdentity(subjectKey: string): Promise<void> {
  await unwrapApi(client.api['tool-identities']({ subjectKey }).delete());
}

/**
 * Uploads an avatar image. Multipart, so it cannot ride on the update route —
 * the two are separate calls even when the dialog saves both at once.
 */
export function uploadToolIdentityImage(
  subjectKey: string,
  image: File
): Promise<ToolIdentityUpdateResponse> {
  return unwrapApi(client.api['tool-identities']({ subjectKey }).image.post({ image }));
}
