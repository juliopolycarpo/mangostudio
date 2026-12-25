import type {
  ChatFileCheckpointSummary,
  FileCheckpointOp,
} from '@mangostudio/shared/file-checkpoints';
import type { Kysely } from 'kysely';

import type { Database, FileCheckpointSelect } from '../../../db/types';
import { listActiveCheckpointsForChat } from '../infrastructure/checkpoint-repository';
import { listUncheckpointedSourcesByMessage } from '../infrastructure/uncheckpointed-source-repository';
import { pathsChangedByOthers } from './outside-changes';

/**
 * The revert preview, per message: what reverting would undo, and — since the
 * manifest only covers builtin mutators — which classes of write it would
 * leave in place.
 *
 * Messages with no manifest rows stay out of the list even when they ran shell
 * or MCP tools. Nothing there claims to be revertable, so there is nothing to
 * qualify.
 */
export async function listChatFileCheckpointSummaries(
  db: Kysely<Database>,
  chatId: string
): Promise<ChatFileCheckpointSummary[]> {
  const rows = await listActiveCheckpointsForChat(db, chatId);
  const byMessage = new Map<string, FileCheckpointSelect[]>();
  for (const row of rows) {
    const ofMessage = byMessage.get(row.messageId);
    if (ofMessage) ofMessage.push(row);
    else byMessage.set(row.messageId, [row]);
  }

  // Only the messages that made the list: the sources are its qualifier, so
  // there is no reason to read the ones belonging to turns it never mentions.
  const uncheckpointedByMessage = await listUncheckpointedSourcesByMessage(db, chatId, [
    ...byMessage.keys(),
  ]);

  return [...byMessage.entries()]
    .map(([messageId, ofMessage]) => ({
      messageId,
      // Paths, not rows: a message may snapshot the same file more than once.
      fileCount: new Set(ofMessage.map((row) => row.path)).size,
      ops: [...new Set(ofMessage.map((row) => row.op as FileCheckpointOp))],
      uncheckpointedSources: uncheckpointedByMessage.get(messageId) ?? [],
      includesShellCapture: ofMessage.some((row) => row.source === 'shell'),
      pathsChangedByOthers: pathsChangedByOthers(ofMessage),
      createdAt: Math.min(...ofMessage.map((row) => row.createdAt)),
    }))
    .sort((left, right) => right.createdAt - left.createdAt);
}
