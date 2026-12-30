/**
 * A hub that is killed between a chat deletion's commit and the removal of its files.
 * Run it with the database and file directories of the hub that starts next. It deletes
 * one of two chats, prints the file paths of both, and kills itself on the first query
 * after the chat's row is gone.
 */

import type { KyselyPlugin } from 'kysely';

import { getDb } from '../../../src/db/database';
import { deleteChatUseCase } from '../../../src/modules/chats/application/delete-chat';
import { runMigrations } from '../../../src/server/migrations';
import { createChatWithFiles } from '../chat-files-fixture';
import { insertTestUser } from '../factories';

await runMigrations(getDb());
const user = await insertTestUser();
const deleted = await createChatWithFiles(user.id);
const kept = await createChatWithFiles(user.id);
await Bun.write(Bun.stdout, JSON.stringify({ deleted, kept }));

let chatDeleted = false;
const killAfterDelete: KyselyPlugin = {
  transformQuery({ node }) {
    // The delete's own transaction has committed by the time anything else is asked.
    if (chatDeleted) process.kill(process.pid, 'SIGKILL');
    chatDeleted = node.kind === 'DeleteQueryNode';
    return node;
  },
  transformResult: ({ result }) => Promise.resolve(result),
};

await deleteChatUseCase(
  { chatId: deleted.chatId, userId: user.id },
  getDb().withPlugin(killAfterDelete)
);
throw new Error('(interrupted-chat-deletion): expected to be killed | received: a finished delete');
