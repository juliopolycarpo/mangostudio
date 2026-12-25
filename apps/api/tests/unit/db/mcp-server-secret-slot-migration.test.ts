/**
 * Migration 078 adds `mcp_servers.secretSlot`. A server saved before it has its secrets in
 * the keychain entry without a suffix, so it must read as `primary` or it loses them.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '077_forget_default_image_timeout';
const TARGET = '078_mcp_server_secret_slot';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { migrateTo } = replay;

async function seedServer(): Promise<void> {
  await sql`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
    VALUES ('user-1', 'user-1', 'user-1@example.test', 0, 0, 0)
  `.execute(replay.db);
  await sql`
    INSERT INTO mcp_servers (id, userId, name, slug, transport, argsJson, envJson, url, enabled, createdAt, updatedAt)
    VALUES ('server-1', 'user-1', 'Docs', 'docs', 'http', '[]', '{}', 'https://docs.test/', 1, 0, 0)
  `.execute(replay.db);
}

describe('078_mcp_server_secret_slot', () => {
  it('keeps the secrets of a server saved before it', async () => {
    await seedServer();

    await migrateTo(TARGET);

    const rows = await sql`SELECT id, secretSlot FROM mcp_servers`.execute(replay.db);
    expect(rows.rows).toEqual([{ id: 'server-1', secretSlot: 'primary' }]);
  });

  it('drops the column on the way down and keeps the row', async () => {
    await seedServer();
    await migrateTo(TARGET);

    await migrateTo(BEFORE);

    const columns = await sql<{ name: string }>`PRAGMA table_info(mcp_servers)`.execute(replay.db);
    expect(columns.rows.map(({ name }) => name)).not.toContain('secretSlot');
    const rows = await sql`SELECT slug FROM mcp_servers`.execute(replay.db);
    expect(rows.rows).toEqual([{ slug: 'docs' }]);
  });
});
