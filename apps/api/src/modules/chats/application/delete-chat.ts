import type { Kysely } from 'kysely';

import { runDurably } from '../../../db/durability';
import type { Database } from '../../../db/types';
import { publishChatListInvalidation } from '../../../services/realtime/chat-list-invalidation';
import { listChatAttachmentPaths } from '../../attachments/infrastructure/attachment-repository';
import { externalSessionManager } from '../../external-agents/application/external-session-manager';
import { listChatCheckpointBlobKeys } from '../../file-checkpoints/infrastructure/checkpoint-repository';
import { listChatGeneratedImageFilenames } from '../../generated-images/application/reclaim-generated-images';
import { abortChatTurns } from '../../generation/application/active-turn-registry';
import { finishPendingRemovals, recordRemoval } from '../../removals/application/pending-removals';
import { deleteChat, verifyChatOwnership } from '../infrastructure/chat-repository';

export interface DeleteChatInput {
  chatId: string;
  userId: string;
}

export async function deleteChatUseCase(
  input: DeleteChatInput,
  db: Kysely<Database>
): Promise<void> {
  // Behind the ownership check, so a request naming somebody else's chat neither
  // learns anything about it nor kills its live turn on the way to deleting nothing.
  if (!(await verifyChatOwnership(input.chatId, input.userId, db))) return;
  // The continuation row cascades away with the chat; this ends the vendor
  // process, which nothing cascades. Before the delete, so the session is never
  // asked to keep running for a conversation that no longer exists.
  // Not awaited: the live turn is told and the session unregistered
  // synchronously, and only the vendor's own close call is left in flight.
  // Awaiting it would hold the delete response for the runtime's full call
  // timeout whenever the machine is reachable but unresponsive.
  void externalSessionManager.reapChat(input.chatId, 'cancelled-by-user').catch(() => undefined);
  // The rows cascade away, the files do not. Their names are read and recorded in
  // the transaction that deletes the rows, so a hub that stops in between still
  // removes them at its next start.
  await runDurably(db, 'chat_delete', (conn) =>
    conn.transaction().execute(async (trx) => {
      await recordRemoval(trx, {
        attachments: await listChatAttachmentPaths(trx, input.chatId),
        generatedImages: [...(await listChatGeneratedImageFilenames(trx, input.chatId))],
        checkpointBlobs: await listChatCheckpointBlobKeys(trx, input.chatId),
      });
      await deleteChat(input.chatId, input.userId, trx);
    })
  );
  // After the delete, so a turn that registers while it runs is stopped too; one
  // that starts later finds no chat. Without this the turn, and any subagent it
  // started, keeps calling the model and running tools with no way to stop it.
  abortChatTurns(input.chatId, input.userId, 'user_cancelled');
  // Every other tab still lists the chat until told otherwise. Announced as soon
  // as the delete commits, ahead of the file removal below, which is
  // housekeeping and can fail without changing what the list shows.
  publishChatListInvalidation(input.userId);
  await finishPendingRemovals(db);
}
