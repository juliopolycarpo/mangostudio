import type { GenerateChatTitleBody, GenerateChatTitleResponse } from '@mangostudio/shared/chat';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function generateChatTitleSuggestion(
  request: GenerateChatTitleBody
): Promise<GenerateChatTitleResponse> {
  return unwrapApi(client.api.chats['title-suggestion'].post(request));
}
