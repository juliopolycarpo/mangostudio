/**
 * Migration 071 creates the reserved owner row that accountless installs are
 * recorded under. Before it, `environment_install_runs.userId` had a foreign key
 * to `user.id` and no row for the CLI's literal `local` user, so the audit insert
 * failed before the installer ran.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { SYSTEM_OWNER_EMAIL, SYSTEM_OWNER_USER_ID } from '../../../src/db/system-owner';
import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '069_message_cascade_lookup_indexes';
const TARGET = '071_system_install_owner';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { migrateTo } = replay;

function insertInstallRunAs(userId: string) {
  return sql`INSERT INTO environment_install_runs
    (id, userId, recipeId, argvJson, startedAt, status, truncated)
    VALUES ('run-1', ${userId}, 'bun.update', '[]', 0, 'running', 0)`.execute(replay.db);
}

describe('071_system_install_owner', () => {
  it('rejects an install run for the reserved owner before the migration', async () => {
    await expect(insertInstallRunAs(SYSTEM_OWNER_USER_ID)).rejects.toThrow(/FOREIGN KEY/i);
  });

  it('lets an install run be recorded under the reserved owner after the migration', async () => {
    await migrateTo(TARGET);

    await insertInstallRunAs(SYSTEM_OWNER_USER_ID);

    const rows = await sql<{ userId: string }>`SELECT userId FROM environment_install_runs`.execute(
      replay.db
    );
    expect(rows.rows).toEqual([{ userId: SYSTEM_OWNER_USER_ID }]);
  });

  it('creates the row the application constants name, with no credential to sign in with', async () => {
    await migrateTo(TARGET);

    const users = await sql<{ id: string; email: string }>`SELECT id, email FROM user`.execute(
      replay.db
    );
    expect(users.rows).toEqual([{ id: SYSTEM_OWNER_USER_ID, email: SYSTEM_OWNER_EMAIL }]);
    const accounts =
      await sql`SELECT 1 FROM account WHERE userId = ${SYSTEM_OWNER_USER_ID}`.execute(replay.db);
    expect(accounts.rows).toHaveLength(0);
    const sessions =
      await sql`SELECT 1 FROM session WHERE userId = ${SYSTEM_OWNER_USER_ID}`.execute(replay.db);
    expect(sessions.rows).toHaveLength(0);
  });

  it('leaves a row that already holds the id alone', async () => {
    await sql`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
      VALUES (${SYSTEM_OWNER_USER_ID}, 'kept', 'kept@example.test', 0, 0, 0)`.execute(replay.db);

    await migrateTo(TARGET);

    const users = await sql<{ name: string }>`SELECT name FROM user`.execute(replay.db);
    expect(users.rows).toEqual([{ name: 'kept' }]);
  });

  it('removes only the reserved row when rolled back', async () => {
    await migrateTo(TARGET);
    await sql`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
      VALUES ('real-user', 'real', 'real@example.test', 0, 0, 0)`.execute(replay.db);

    await migrateTo(BEFORE);

    const users = await sql<{ id: string }>`SELECT id FROM user`.execute(replay.db);
    expect(users.rows).toEqual([{ id: 'real-user' }]);
  });
});
