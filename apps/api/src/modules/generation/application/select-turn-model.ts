import { selectChatTextModel } from '@mangostudio/shared/generation';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import type { OwnedChatRecord } from '../../chats/infrastructure/chat-repository';
import { findLastUsedTextModel } from '../../messages/infrastructure/message-repository';

export interface SelectTurnModelInput {
  readonly chat: Pick<OwnedChatRecord, 'textModel' | 'model'>;
  readonly chatId: string;
  readonly requestedModel?: string;
  /** The model of the agent the turn runs as, when that agent sets one. */
  readonly agentModel?: string;
}

/**
 * The model id a chat's turn asks `resolveModel` for, in the order
 * `selectChatTextModel` documents. Undefined leaves the first available model.
 *
 * // Usage: resolveModel({ requestedModel: await selectTurnModel({ chat, chatId }, db), ... })
 */
export async function selectTurnModel(
  input: SelectTurnModelInput,
  db: Kysely<Database>
): Promise<string | undefined> {
  const sources = {
    requestedModel: input.requestedModel,
    chatTextModel: input.chat.textModel,
    chatModel: input.chat.model,
    agentModel: input.agentModel,
  };
  // The history is read only when nothing names a model.
  return (
    selectChatTextModel(sources) ??
    selectChatTextModel({ lastUsedModel: await findLastUsedTextModel(input.chatId, db) })
  );
}
