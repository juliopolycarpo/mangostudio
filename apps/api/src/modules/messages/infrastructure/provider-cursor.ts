import { type Kysely, sql } from 'kysely';

import type { Database } from '../../../db/types';

/**
 * `chats.lastProviderState` names a conversation the provider holds. A turn may
 * continue from it only while that conversation says the same as the transcript,
 * so whatever adds to or rewrites the transcript clears it, and only a turn that
 * finished saves one. Without a cursor the next turn replays the stored history.
 */
export async function clearProviderCursor(chatId: string, db: Kysely<Database>): Promise<void> {
  await db
    .updateTable('chats')
    .set({ lastProviderState: null })
    .where('id', '=', chatId)
    .where('lastProviderState', 'is not', null)
    .execute();
}

/**
 * Saves the cursor of the turn that produced `messageId`, unless a message was
 * stored after it or another turn is still writing: the provider never saw those.
 */
export async function saveProviderCursor(
  input: { readonly chatId: string; readonly messageId: string; readonly cursor: string },
  db: Kysely<Database>
): Promise<void> {
  await db
    .updateTable('chats')
    .set({ lastProviderState: input.cursor })
    .where('id', '=', input.chatId)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('messages as other')
            .innerJoin('messages as own', 'own.chatId', 'other.chatId')
            .select('other.id')
            .where('own.id', '=', input.messageId)
            .where('other.id', '!=', input.messageId)
            .where('other.interactionMode', '!=', 'image')
            .where((or) =>
              or.or([
                or('other.isGenerating', '=', 1),
                or(sql.ref('other.rowid'), '>', sql.ref('own.rowid')),
              ])
            )
        )
      )
    )
    .execute();
}
