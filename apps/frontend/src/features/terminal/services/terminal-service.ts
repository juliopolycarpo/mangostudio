/**
 * Terminal HTTP: availability, the session list, and the open/rename/close
 * lifecycle.
 */

import type { TerminalOpenBody, TerminalRenameBody } from '@mangostudio/shared/terminal';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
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
  return useQuery({ ...terminalSessionsQueryOptions(environmentId, chatId), enabled });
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
 * What a surface showing a live terminal passes as `onExit`: nothing else
 * observes the process ending, and it frees a seat under the per-user cap.
 */
export function useRefreshTerminals(): () => Promise<void> {
  const queryClient = useQueryClient();
  return () => invalidateTerminals(queryClient);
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
