import type {
  ChatFileCheckpointSummary,
  FileCheckpointOp,
} from '@mangostudio/shared/file-checkpoints';
import type { Kysely } from 'kysely';

import type { Database, FileCheckpointSelect } from '../../../db/types';
import { listActiveCheckpointsForChat } from '../infrastructure/checkpoint-repository';
import {
  listUncheckpointedSourcesByMessage,
  listUnrecordedOnlyMessages,
  listUnrecordedPathsByMessage,
} from '../infrastructure/uncheckpointed-source-repository';
import { pathsChangedByOthers } from './outside-changes';

/**
 * The revert preview, per message: what reverting would undo, and — since the
 * manifest only covers builtin mutators — which classes of write it would
 * leave in place.
 *
 * Messages with no manifest rows stay out of the list even when they ran shell
 * or MCP tools. Nothing there claims to be revertable, so there is nothing to
 * qualify. A file tool without a known outcome is the exception: it is listed
 * with a `fileCount` of 0, so the user learns that no copy was kept.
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

  const unrecordedOnly = await listUnrecordedOnlyMessages(db, chatId);
  // Only the messages that made the list: the sources are its qualifier, so
  // there is no reason to read the ones belonging to turns it never mentions.
  const listed = [...byMessage.keys(), ...unrecordedOnly.map((entry) => entry.messageId)];
  const uncheckpointedByMessage = await listUncheckpointedSourcesByMessage(db, chatId, listed);
  const unrecorded = await listUnrecordedPathsByMessage(db, chatId, listed);
  const unrecordedPathsOf = (messageId: string) => {
    const paths = unrecorded.get(messageId);
    return paths ? { unrecordedPaths: paths } : {};
  };

  const summaries: ChatFileCheckpointSummary[] = [...byMessage.entries()].map(
    ([messageId, ofMessage]) => ({
      messageId,
      // Paths, not rows: a message may snapshot the same file more than once.
      fileCount: new Set(ofMessage.map((row) => row.path)).size,
      ops: [...new Set(ofMessage.map((row) => row.op as FileCheckpointOp))],
      uncheckpointedSources: uncheckpointedByMessage.get(messageId) ?? [],
      ...unrecordedPathsOf(messageId),
      includesShellCapture: ofMessage.some((row) => row.source === 'shell'),
      pathsChangedByOthers: pathsChangedByOthers(ofMessage),
      createdAt: Math.min(...ofMessage.map((row) => row.createdAt)),
    })
  );
  for (const { messageId, createdAt } of unrecordedOnly) {
    summaries.push({
      messageId,
      fileCount: 0,
      ops: [],
      uncheckpointedSources: uncheckpointedByMessage.get(messageId) ?? [],
      ...unrecordedPathsOf(messageId),
      includesShellCapture: false,
      pathsChangedByOthers: [],
      createdAt: Number(createdAt),
    });
  }
  return summaries.sort((left, right) => right.createdAt - left.createdAt);
}
