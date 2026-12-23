import type {
  CompactChatBody,
  ContextCompactionResponse,
  SummarizeToNewChatBody,
} from '@mangostudio/shared/chat';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function compactChat(
  chatId: string,
  body: CompactChatBody
): Promise<ContextCompactionResponse> {
  return unwrapApi(client.api.chats({ id: chatId }).compact.post(body));
}

export async function summarizeToNewChat(
  chatId: string,
  body: SummarizeToNewChatBody
): Promise<ContextCompactionResponse> {
  const chat = client.api.chats({ id: chatId });
  return unwrapApi(chat['summarize-to-new-chat'].post(body));
}
