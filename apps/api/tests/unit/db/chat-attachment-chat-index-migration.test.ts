/**
 * Migration 081 indexes the column that deleting a chat looks its attachments up by. The plan is
 * that of the statement the repository really sends, so a change that loses the index fails here.
 */

import { describe, expect, it } from 'bun:test';

import type { Kysely } from 'kysely';

import type { Database } from '../../../src/db/types';
import { listChatAttachmentPaths } from '../../../src/modules/attachments/infrastructure/attachment-repository';
import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '080_message_pending_writes';
const TARGET = '081_chat_attachment_chat_index';

const replay = useMigrationDatabase({ from: BEFORE });

async function lookupPlan(): Promise<string[]> {
  const before = replay.executed.length;
  await listChatAttachmentPaths(replay.db as Kysely<Database>, 'chat-1');
  const query = replay.executed[before];
  if (query === undefined) throw new Error('expected one statement | received: none');
  return replay.planOf(query);
}

function indexNames(): string[] {
  return replay.sqlite
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_chat_attachments_chat', 'idx_chat_attachments_user_chat')`
    )
    .all()
    .map((row) => row.name);
}

describe(TARGET, () => {
  it('turns the scan for the attachments of a chat into a search', async () => {
    expect((await lookupPlan())[0]).toStartWith('SCAN chat_attachments');

    await replay.migrateTo(TARGET);

    expect((await lookupPlan())[0]).toContain(
      'SEARCH chat_attachments USING INDEX idx_chat_attachments_chat (chatId=?)'
    );
  });

  it('replaces the index that another one covers, and restores it on the way down', async () => {
    await replay.migrateTo(TARGET);
    expect(indexNames()).toEqual(['idx_chat_attachments_chat']);

    await replay.migrateTo(BEFORE);
    expect(indexNames()).toEqual(['idx_chat_attachments_user_chat']);
  });
});
