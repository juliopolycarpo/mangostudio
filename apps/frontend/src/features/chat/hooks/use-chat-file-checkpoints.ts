import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

const chatFileCheckpointKeys = {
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
  });
}

export function invalidateChatFileCheckpoints(
  queryClient: ReturnType<typeof useQueryClient>,
  chatId: string
): void {
  void queryClient.invalidateQueries({ queryKey: chatFileCheckpointKeys.detail(chatId) });
}
