/**
 * The signed-in browsers of the account, and what changes them.
 */

import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { isAuthFailure } from '@/features/bootstrap/shell-bootstrap';
import { authClient } from '@/lib/auth-client';
import { replaceSession, scheduleLoginRedirect } from '@/lib/auth-navigate';

import {
  deleteAccount,
  endAccountSession,
  endOtherAccountSessions,
  listAccountSessions,
  previewAccountDeletion,
} from './api';

const accountKeys = {
  sessions: () => ['account', 'sessions'] as const,
  deletion: () => ['account', 'deletion'] as const,
};

export function accountSessionsQueryOptions() {
  return queryOptions({ queryKey: accountKeys.sessions(), queryFn: listAccountSessions });
}

export function useAccountSessions() {
  return useQuery(accountSessionsQueryOptions());
}

/** Ends one session by id, or with `'others'` every one but this browser's. */
export function useEndAccountSessions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (target: 'others' | { readonly id: string }) => {
      if (target === 'others') await endOtherAccountSessions();
      else await endAccountSession(target.id);
    },
    // A session that ended meanwhile answers 404, and then the list is what is stale.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: accountKeys.sessions() }),
  });
}

export interface PasswordChange {
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly endOtherSessions: boolean;
}

/** Why the hub refused a password change. `null` code: it could not be reached. */
export class PasswordChangeError extends Error {
  constructor(readonly code: string | null) {
    super(`The password was not changed: ${code ?? 'no answer'}`);
    this.name = 'PasswordChangeError';
  }
}

export function useChangePassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ currentPassword, newPassword, endOtherSessions }: PasswordChange) => {
      // Ending the others also gives this browser a new session in the answer.
      const { error } = await replaceSession(() =>
        authClient.changePassword({
          currentPassword,
          newPassword,
          revokeOtherSessions: endOtherSessions,
        })
      ).catch(() => ({ error: { code: undefined } }));
      if (error) throw new PasswordChangeError(error.code ?? null);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accountKeys.sessions() });
      // Requests that ran while the session was being replaced were refused.
      void queryClient.invalidateQueries({
        predicate: ({ state }) => isAuthFailure(state.error),
      });
    },
    // The variables are two passwords, and React Query keeps a finished mutation around.
    gcTime: 0,
  });
}

/** What a deletion leaves behind; read each time the question is asked. */
export function useAccountDeletionPreview() {
  return useQuery({
    queryKey: accountKeys.deletion(),
    queryFn: previewAccountDeletion,
    staleTime: 0,
  });
}

export function useDeleteAccount() {
  return useMutation({
    mutationFn: deleteAccount,
    // The session went with the account.
    onSuccess: scheduleLoginRedirect,
    // The variable is the password.
    gcTime: 0,
  });
}
