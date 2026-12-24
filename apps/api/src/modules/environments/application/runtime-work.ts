/**
 * What is running on an environment's runtime right now, so an action that
 * would replace its connection can leave that work alone and name it.
 */

import { getDb } from '../../../db/database';
import { listActiveTurns } from '../../generation/application/active-turn-registry';
import { terminalSessionService } from '../../terminals/application/terminal-session-service';
import { installService } from './install-service';

/** Work that ends when the runtime connection does, counted per kind. */
export interface RuntimeWork {
  readonly replies: number;
  readonly terminals: number;
  readonly installs: number;
}

/**
 * Counts the replies, open terminals and tool installs that use the runtime.
 *
 * @example
 * const work = await readRuntimeWork(userId, 'build-box');
 */
export async function readRuntimeWork(userId: string, environmentId: string): Promise<RuntimeWork> {
  const chatIds = listActiveTurns()
    .filter((turn) => turn.userId === userId)
    .map((turn) => turn.chatId);
  const chats = chatIds.length
    ? await getDb()
        .selectFrom('chats')
        .select('id')
        .where('id', 'in', chatIds)
        .where('environmentId', '=', environmentId)
        .execute()
    : [];

  const terminals = terminalSessionService
    .list(userId, { environmentId })
    .filter((session) => session.status !== 'exited').length;
  return {
    replies: chats.length,
    terminals,
    installs: installService.countActiveRuns(userId, environmentId),
  };
}

/**
 * The work in words, or null when there is none.
 *
 * @example
 * describeRuntimeWork({ replies: 1, terminals: 2, installs: 0 }); // '1 running reply, 2 open terminals'
 */
export function describeRuntimeWork(work: RuntimeWork): string | null {
  const count = (amount: number, one: string, many: string) =>
    amount === 0 ? [] : [`${amount} ${amount === 1 ? one : many}`];
  const parts = [
    ...count(work.replies, 'running reply', 'running replies'),
    ...count(work.terminals, 'open terminal', 'open terminals'),
    ...count(work.installs, 'tool install', 'tool installs'),
  ];
  return parts.length > 0 ? parts.join(', ') : null;
}
