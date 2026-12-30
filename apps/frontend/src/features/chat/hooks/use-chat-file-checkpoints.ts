import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { invalidateGitScopes } from '@/features/workspace/hooks/use-git-state';
import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export const chatFileCheckpointKeys = {
  all: ['chat-file-checkpoints'] as const,
  detail: (chatId: string) => [...chatFileCheckpointKeys.all, chatId] as const,
};

export function useChatFileCheckpoints(chatId: string | null) {
  return useQuery({
    queryKey: chatFileCheckpointKeys.detail(chatId ?? ''),
    queryFn: () => unwrapApi(client.api.chats({ id: chatId ?? '' }).checkpoints.get()),
    enabled: !!chatId,
  });
}

export function useRevertChatFileCheckpoints(chatId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) =>
      unwrapApi(
        client.api
          .chats({ id: chatId ?? '' })
          .checkpoints({ messageId })
          .revert.post()
      ),
    onSuccess: () => {
      if (chatId) {
        void queryClient.invalidateQueries({ queryKey: chatFileCheckpointKeys.detail(chatId) });
      }
    },
    // The hub tells every tab. This one does not wait for it, so the panel is right without a
    // realtime connection too. Also after a failure, which can leave some files restored.
    onSettled: () => {
      if (chatId) void invalidateGitScopes(queryClient, chatId, ['state', 'diffs']);
    },
  });
}

export function invalidateChatFileCheckpoints(
  queryClient: ReturnType<typeof useQueryClient>,
  chatId: string
): void {
  void queryClient.invalidateQueries({ queryKey: chatFileCheckpointKeys.detail(chatId) });
}
