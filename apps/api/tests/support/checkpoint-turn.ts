import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../src/db/database';
import type { ToolContext } from '../../src/services/tools/types';
import { type ChatFixture, insertTestChat, insertTestMessage } from './factories';

export interface CheckpointTurn {
  tempDir: string;
  chat: ChatFixture;
  messageId: string;
  /** Turn context as the generation layer builds it: message-scoped, db-backed. */
  turnContext: () => ToolContext;
}

/**
 * A fresh chat, assistant message and working directory for one checkpoint
 * test. A new directory per test also isolates read freshness, which the
 * runtime keys by chat and path for as long as its process lives. The caller
 * removes `tempDir`.
 *
 * @example
 * ({ tempDir, chat, messageId, turnContext } = await insertCheckpointTurn(user.id, 'crlf-'));
 */
export async function insertCheckpointTurn(
  userId: string,
  tempDirPrefix: string
): Promise<CheckpointTurn> {
  const tempDir = mkdtempSync(join(tmpdir(), tempDirPrefix));
  const chat = await insertTestChat(userId);
  const messageId = fixtures.uuid();
  await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
  return {
    tempDir,
    chat,
    messageId,
    turnContext: () => ({
      userId: chat.userId,
      chatId: chat.id,
      assistantMessageId: messageId,
      db: getDb(),
      workdir: tempDir,
      parameters: {},
    }),
  };
}
