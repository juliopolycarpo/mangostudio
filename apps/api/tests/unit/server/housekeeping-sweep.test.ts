import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDb } from '../../../src/db/database';
import { startHousekeepingSweep } from '../../../src/server/housekeeping-sweep';
import { runMigrations } from '../../../src/server/migrations';
import { insertTestUser } from '../../support/factories';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

const folders: string[] = [];

afterEach(async () => {
  for (const path of folders.splice(0)) {
    await removeFixtureDir({ role: 'housekeeping-sweep', path });
  }
});

describe('startHousekeepingSweep', () => {
  it('rotates the hub log on each pass', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'mango-housekeeping-'));
    folders.push(folder);
    const log = join(folder, 'service.log');
    writeFileSync(log, 'a long enough log\n');
    const sweep = startHousekeepingSweep(getDb(), log, 4);

    await sweep.run();
    await sweep.stop();

    expect(readFileSync(`${log}.1`, 'utf8')).toBe('a long enough log\n');
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  it('deletes the sessions that expired since the hub started', async () => {
    await runMigrations(getDb());
    const user = await insertTestUser();
    const session = (id: string, expiresAt: string) => ({
      id,
      token: `${id}-token`,
      userId: user.id,
      expiresAt,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ipAddress: null,
      userAgent: null,
    });
    await getDb()
      .insertInto('session')
      .values([
        session('expired', '2026-01-02T00:00:00.000Z'),
        session('live', '2999-01-01T00:00:00.000Z'),
      ])
      .execute();
    const sweep = startHousekeepingSweep(getDb(), '');

    await sweep.run();
    await sweep.stop();

    const left = await getDb()
      .selectFrom('session')
      .select('id')
      .where('userId', '=', user.id)
      .execute();
    expect(left.map((row) => row.id)).toEqual(['live']);
  });
});
