/**
 * Terminal HTTP: availability, the session list, and the open/rename/close
 * lifecycle.
 */

import { ENVIRONMENTS_TOPIC } from '@mangostudio/shared/realtime';
import type { TerminalOpenBody, TerminalRenameBody } from '@mangostudio/shared/terminal';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { client } from '@/lib/api-client';
import { invalidateForSignal } from '@/lib/realtime/read-after-subscribe';
import { useRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { ApiError, unwrapApi } from '@/lib/utils';

export const terminalKeys = {
  all: ['terminals'] as const,
  availability: (environmentId: string) =>
    [...terminalKeys.all, 'availability', environmentId] as const,
  /** Prefix shared by every `chatId` scoping of one environment's sessions — the key an invalidation targets. */
  sessionsForEnvironment: (environmentId: string) =>
    [...terminalKeys.all, 'sessions', environmentId] as const,
  sessions: (environmentId: string, chatId?: string | null) =>
    [...terminalKeys.sessionsForEnvironment(environmentId), chatId ?? null] as const,
};

export function terminalAvailabilityQueryOptions(environmentId: string) {
  return queryOptions({
    queryKey: terminalKeys.availability(environmentId),
    queryFn: () => unwrapApi(client.api.terminals.availability.get({ query: { environmentId } })),
  });
}

export function useTerminalAvailabilityQuery(environmentId: string, enabled = true) {
  return useQuery({ ...terminalAvailabilityQueryOptions(environmentId), enabled });
}

export function terminalSessionsQueryOptions(environmentId: string, chatId?: string | null) {
  return queryOptions({
    queryKey: terminalKeys.sessions(environmentId, chatId),
    queryFn: async () => {
      const { sessions } = await unwrapApi(
        client.api.terminals.get({ query: { environmentId, chatId: chatId ?? undefined } })
      );
      return sessions;
    },
  });
}

export function useTerminalSessionsQuery(
  environmentId: string,
  chatId: string | null | undefined,
  enabled = true
) {
  useRefreshTerminalsWithEnvironments();
  return useQuery({ ...terminalSessionsQueryOptions(environmentId, chatId), enabled });
}

/**
 * Nothing announces that a hub restart or a dropped runtime ended terminals, so
 * lists and availability are read again when the realtime socket comes back and
 * when a runtime connects or drops. The second matters after a restart, when the
 * first answer can still be "disconnected".
 */
function useRefreshTerminalsWithEnvironments(): void {
  const queryClient = useQueryClient();
  useRealtimeInvalidation(ENVIRONMENTS_TOPIC, 'terminals', (signal) =>
    invalidateForSignal(queryClient, signal, { queryKey: terminalKeys.all })
  );
}

/**
 * Every mutation below invalidates the whole terminal cache tree rather than
 * one scoped key. The rail panel (scoped to one chat) and the `/terminal`
 * page (scoped to one environment, every chat) read overlapping but
 * differently-keyed queries, and a session list is small enough that
 * refetching both is cheaper than teaching each mutation which of the two
 * callers is looking at it.
 */
function invalidateTerminals(queryClient: ReturnType<typeof useQueryClient>): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: terminalKeys.all });
}

/**
 * For a surface showing a live terminal, which alone observes it ending (the
 * `exit` frame, or a socket close that says the session is gone). An ended
 * terminal also frees a seat under the per-user cap.
 */
export function useRefreshTerminals(): () => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(() => invalidateTerminals(queryClient), [queryClient]);
}

export function useOpenTerminalMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: TerminalOpenBody) => {
      const { session } = await unwrapApi(client.api.terminals.post(body));
      return session;
    },
    onSuccess: () => invalidateTerminals(queryClient),
  });
}

export function useRenameTerminalMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      body,
    }: {
      readonly id: string;
      readonly body: TerminalRenameBody;
    }) => {
      const { session } = await unwrapApi(client.api.terminals({ id }).patch(body));
      return session;
    },
    // A refusal can mean that the listed terminal has ended, so the list is out of date.
    onSettled: () => invalidateTerminals(queryClient),
  });
}

export function useCloseTerminalMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const { error } = await client.api.terminals({ id }).delete();
      // A terminal the hub no longer has is as closed as it was asked to be.
      if (error && error.status !== 404) throw new ApiError(error.value);
    },
    onSettled: () => invalidateTerminals(queryClient),
  });
}
