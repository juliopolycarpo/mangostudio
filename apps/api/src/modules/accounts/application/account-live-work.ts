/**
 * Ends what an account has running: replies, agent sessions, terminals, installs,
 * MCP servers and machine connections. The runtimes end the processes they started
 * when their connection closes.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { disposeMcpServer } from '../../../services/mcp/connection-manager';
import { getRuntimeConnectionManager } from '../../../services/runtime-client/runtime-connection-manager';
import { cancelPendingChatGptOAuth } from '../../connectors/application/chatgpt-oauth';
import { installService } from '../../environments/application/install-service';
import { runtimeLifecycleService } from '../../environments/application/runtime-lifecycle-service';
import { externalSessionManager } from '../../external-agents/application/external-session-manager';
import { abortRepliesOf, hasRunningReply } from '../../generation/application/reply-shutdown';
import { terminalSessionService } from '../../terminals/application/terminal-session-service';

const logger = createDiagnosticLogger('account-live-work');

/** How long each step waits for work that was told to end. */
const STOP_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 50;

async function endReplies(userId: string): Promise<void> {
  // The sessions of vendor agents first: their end is what tells such a reply why.
  const reaped = externalSessionManager.reapScope({ userId }, 'cancelled-by-user');
  abortRepliesOf(userId, 'user_cancelled');
  await reaped;
  // A reply stores its last text when it ends; after the rows are gone it could not.
  const deadline = performance.now() + STOP_TIMEOUT_MS;
  while (hasRunningReply(userId) && performance.now() < deadline) await Bun.sleep(POLL_INTERVAL_MS);
}

async function endInstalls(userId: string, environmentIds: readonly string[]): Promise<void> {
  for (const id of environmentIds) runtimeLifecycleService.cancelForEnvironment(userId, id);
  for (const run of await installService.listRuns(userId)) {
    if (run.finishedAt === null) await installService.cancel(run.id, userId);
  }
}

/**
 * Stops the account's running work and closes its connections. Close the account first
 * (`closeAccount`), or what ends here can start again. A step that fails or
 * takes too long is logged and passed over: nothing it holds can write for an
 * account whose rows are gone, and an unreachable machine must not block a deletion.
 *
 * @example
 * await stopAccountWork(getDb(), userId);
 */
export async function stopAccountWork(db: Kysely<Database>, userId: string): Promise<void> {
  const attempt = async (step: string, work: () => unknown): Promise<void> => {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error(`no answer after ${STOP_TIMEOUT_MS} ms`)),
      STOP_TIMEOUT_MS
    );
    try {
      await Promise.race([work(), timeout.promise]);
    } catch (error) {
      logger.warn('step_failed', { step, userId, error: String(error) });
    } finally {
      clearTimeout(timer);
    }
  };
  const idsIn = async (table: 'environments' | 'mcp_servers') =>
    (await db.selectFrom(table).select('id').where('userId', '=', userId).execute()).map(
      ({ id }) => id
    );
  const environmentIds = [LOCAL_ENVIRONMENT_ID, ...(await idsIn('environments'))];
  const serverIds = await idsIn('mcp_servers');

  await Promise.all([
    attempt('replies', () => endReplies(userId)),
    attempt('terminals', () =>
      Promise.all(
        terminalSessionService
          .list(userId)
          .map(({ id }) => terminalSessionService.close(userId, id))
      )
    ),
    attempt('installs', () => endInstalls(userId, environmentIds)),
    attempt('chatgpt-sign-in', () => cancelPendingChatGptOAuth(userId)),
  ]);
  await attempt('mcp-servers', () =>
    Promise.all(serverIds.map((id) => disposeMcpServer(userId, id)))
  );
  // Last: everything above still talks to the machines.
  await attempt('machines', () => getRuntimeConnectionManager().disconnectUser(userId));
}
