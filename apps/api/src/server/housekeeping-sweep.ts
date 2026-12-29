/**
 * What a hub that runs for months has to keep cleaning up: its log, which its supervisor
 * only appends to, and the sessions of browsers that never came back.
 */

import type { Kysely } from 'kysely';

import { deleteExpiredSessions } from '../db/expired-sessions';
import type { Database } from '../db/types';
import { createDiagnosticLogger } from '../lib/logger';
import { rotateLogFile } from './hub-log-rotation';
import { type PeriodicSweep, startPeriodicSweep } from './periodic-sweep';

export const HOUSEKEEPING_INTERVAL_MS = 60_000;

/**
 * `logFile` is the file this hub's output goes to, empty for a foreground `serve`.
 *
 * @example const sweep = startHousekeepingSweep(getDb(), process.env.MANGO_LOG_FILE ?? '');
 */
export function startHousekeepingSweep(
  db: Kysely<Database>,
  logFile: string,
  maxLogBytes?: number
): PeriodicSweep {
  const logger = createDiagnosticLogger('housekeeping');
  let rotate = logFile !== '';
  return startPeriodicSweep({
    scope: 'housekeeping',
    intervalMs: HOUSEKEEPING_INTERVAL_MS,
    sweep: async () => {
      if (rotate) {
        try {
          rotateLogFile(logFile, maxLogBytes);
        } catch (error) {
          // Said once: a line for each pass would grow the file it could not empty.
          rotate = false;
          logger.warn('log_rotation_unavailable', { logFile, error });
        }
      }
      await deleteExpiredSessions(db);
    },
  });
}
