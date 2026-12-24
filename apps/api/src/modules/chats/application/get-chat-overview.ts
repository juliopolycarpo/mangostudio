import type { ChatFolder, ChatOverview } from '@mangostudio/shared/chat';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { listUsageGroupsByUserId } from '../infrastructure/chat-repository';

const WEEK_MS = 7 * 86_400_000;

/**
 * What all of a user's chats add up to: one entry per folder, and how many
 * chats each harness was active in over the last week.
 *
 * @example
 * const { folders, weeklySessions } = await getChatOverviewUseCase(userId, db);
 */
export async function getChatOverviewUseCase(
  userId: string,
  db: Kysely<Database>
): Promise<ChatOverview> {
  const groups = await listUsageGroupsByUserId(userId, Date.now() - WEEK_MS, db);
  const folders = new Map<string, ChatFolder>();
  const weeklySessions: Record<string, number> = {};
  for (const { environmentId, workdir, runner, latestChat, ...counts } of groups) {
    if (counts.recentSessionCount > 0) {
      const harness = runner.kind === 'mangostudio' ? 'mangostudio' : runner.targetId;
      weeklySessions[harness] = (weeklySessions[harness] ?? 0) + counts.recentSessionCount;
    }
    if (!workdir) continue;
    // The same path on two machines is two folders.
    const key = JSON.stringify([environmentId, workdir]);
    const folder = folders.get(key);
    if (folder) {
      folder.sessionCount += counts.sessionCount;
      folder.runners.push(runner);
      continue;
    }
    folders.set(key, {
      environmentId,
      workdir,
      sessionCount: counts.sessionCount,
      latestChat,
      runners: [runner],
    });
  }
  return { folders: [...folders.values()], weeklySessions };
}
