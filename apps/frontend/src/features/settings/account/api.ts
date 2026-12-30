import type {
  AccountDeletionPreview,
  AccountSessionList,
  EndOtherSessionsResponse,
} from '@mangostudio/shared/auth';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function listAccountSessions(): Promise<AccountSessionList> {
  return unwrapApi(client.api.account.sessions.get());
}

export async function endAccountSession(id: string): Promise<void> {
  await unwrapApi(client.api.account.sessions({ id }).delete());
}

export function endOtherAccountSessions(): Promise<EndOtherSessionsResponse> {
  return unwrapApi(client.api.account.sessions.delete());
}

export function previewAccountDeletion(): Promise<AccountDeletionPreview> {
  return unwrapApi(client.api.account.deletion.get());
}

export async function deleteAccount(password: string): Promise<void> {
  await unwrapApi(client.api.account.delete({ password }));
}
