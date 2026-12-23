import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mango-migrate-script-'));
});

afterEach(() => {
  removeFixtureDirSync({ role: 'migrate-script', path: home });
});

/** `bun run migrate`, on a database of its own. */
function runMigrateScript(databasePath: string): string {
  const child = Bun.spawnSync({
    cmd: [process.execPath, 'run', 'src/db/migrate.ts'],
    cwd: join(import.meta.dir, '../../..'),
    // Outside of tests, so the script opens the database it is told to.
    env: {
      ...process.env,
      NODE_ENV: 'development',
      HOME: home,
      USERPROFILE: home,
      DATABASE_PATH: databasePath,
    },
  });
  const output = `${child.stdout.toString()}${child.stderr.toString()}`;
  if (child.exitCode !== 0) {
    throw new Error(`(migrate script): expected exit 0 | received: ${child.exitCode} ${output}`);
  }
  return output;
}

it('creates the schema, and has nothing left to do on a second run', () => {
  const databasePath = join(home, 'database.sqlite');
  const appliedMigrations = (): number => {
    const database = new Database(databasePath, { readonly: true });
    try {
      return database.query('select name from kysely_migration').all().length;
    } finally {
      database.close();
    }
  };

  expect(runMigrateScript(databasePath)).toContain('All migrations applied successfully');
  const afterFirstRun = appliedMigrations();
  expect(afterFirstRun).toBeGreaterThan(0);

  runMigrateScript(databasePath);
  expect(appliedMigrations()).toBe(afterFirstRun);
});
