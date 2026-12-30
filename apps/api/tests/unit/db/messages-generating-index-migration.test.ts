/**
 * Migration 058 adds a partial index over generating messages, and the
 * recovery scans that run at boot and every sweep interval must actually use
 * it. The plan is read from the exact SQL and parameters the production
 * functions send, against a real (in-memory) SQLite engine, so a reshaped
 * query that stops matching the index fails here.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import { type CompiledQuery } from 'kysely';

import { reconcileExternalTurns } from '../../../src/modules/external-agents/application/external-turn-recovery';
import { reconcileStaleTurns } from '../../../src/modules/generation/application/turn-recovery';
import { useMigrationDatabase } from '../../support/migration-database';

const TARGET = '058_messages_generating_index';
const PREVIOUS = '057_drop_attempt_connection_revision';
const INDEX = 'idx_messages_generating';

const replay = useMigrationDatabase();
const { executed, indexSql, migrateTo, planOf } = replay;

/** The one generating-message scan a recovery pass sent, as executed. */
function capturedRecoveryScan(): CompiledQuery {
  const scans = executed.filter(
    (query) =>
      /^select .* from "messages" where /.test(query.sql) && query.sql.includes('"isGenerating"')
  );
  if (scans.length !== 1) {
    throw new Error(
      `expected captured recovery scan: 1 | received: ${scans.length} (${JSON.stringify(
        executed.map((query) => query.sql)
      )})`
    );
  }
  return scans[0] as CompiledQuery;
}

describe('058_messages_generating_index', () => {
  it('creates a partial index holding only generating messages', async () => {
    await migrateTo(PREVIOUS);
    expect(await indexSql(INDEX)).toBeNull();

    await migrateTo(TARGET);

    expect(await indexSql(INDEX)).toBe(
      `CREATE INDEX "${INDEX}" on "messages" ("isGenerating") where "isGenerating" = 1`
    );
  });

  it('drops the index on the way down', async () => {
    await migrateTo(TARGET);

    await migrateTo(PREVIOUS);

    expect(await indexSql(INDEX)).toBeNull();
  });
});

describe('generating-message recovery scans', () => {
  const expectedPlan = [`SEARCH messages USING INDEX ${INDEX} (isGenerating=?)`];

  beforeEach(async () => {
    await migrateTo(TARGET);
    executed.length = 0;
  });

  it('boot external-turn recovery reads through the partial index', async () => {
    await reconcileExternalTurns({ reason: 'hub-restarted' }, replay.db);

    expect(planOf(capturedRecoveryScan())).toEqual(expectedPlan);
  });

  it('boot stale-turn recovery reads through the partial index', async () => {
    await reconcileStaleTurns({ reasonCode: 'server_restart' }, replay.db);

    expect(planOf(capturedRecoveryScan())).toEqual(expectedPlan);
  });

  it('the periodic stale-turn sweep reads through the partial index', async () => {
    await reconcileStaleTurns({ reasonCode: 'unknown', isActive: () => false }, replay.db);

    expect(planOf(capturedRecoveryScan())).toEqual(expectedPlan);
  });
});
