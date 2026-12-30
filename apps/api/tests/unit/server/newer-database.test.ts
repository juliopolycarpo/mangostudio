import { Database as SQLiteDatabase } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Migrator } from 'kysely/migration';

import { allMigrations } from '../../../src/db/migrations';
import {
  databaseCopiesDir,
  keepPendingCopies,
  KEPT_DATABASE_COPIES,
  listDatabaseCopies,
  saveDatabaseCopy,
} from '../../../src/db/pre-migration-copy';
import { executedMigrations, recordSchemaVersion } from '../../../src/db/schema-versions';
import { runMigrations } from '../../../src/server/migrations';
import { rollbackDatabaseWarning } from '../../../src/server/newer-database';
import { DATABASE_FILE_NAME, ObservedFileDatabase } from '../../support/observed-file-database';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

const MIGRATION_NAMES = Object.keys(allMigrations).sort();
const LAST_MIGRATION = MIGRATION_NAMES.at(-1) as string;
const FUTURE_MIGRATION = '999_from_a_newer_version';

let directory: string;
let databasePath: string;
let database: ObservedFileDatabase;
let warnings: string[];
let warnSpy: ReturnType<typeof spyOn<Console, 'warn'>>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mango-newer-database-'));
  databasePath = join(directory, DATABASE_FILE_NAME);
  database = new ObservedFileDatabase(directory);
  warnings = [];
  warnSpy = spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => {
    warnings.push(parts.map(String).join(' '));
  });
});

afterEach(async () => {
  warnSpy.mockRestore();
  await database.destroy();
  await removeFixtureDir({ role: 'newer-database', path: directory });
});

/** Brings the database to the schema of the version before this one, with one user in it. */
async function migrateToPreviousVersion(): Promise<void> {
  const older = Object.fromEntries(
    Object.entries(allMigrations).filter(([name]) => name !== LAST_MIGRATION)
  );
  const { error } = await new Migrator({
    db: database.db,
    provider: { getMigrations: () => Promise.resolve(older) },
  }).migrateToLatest();
  if (error)
    throw new Error('migrating the fixture to the previous version failed', { cause: error });
  await database.db
    .insertInto('user')
    .values({
      id: 'before-update',
      name: 'Before',
      email: 'before@example.test',
      emailVerified: 0,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    } as never)
    .execute();
}

/** What a newer version leaves behind: a migration this build has never heard of. */
function applyFutureMigration(): void {
  database.sqlite
    .query('INSERT INTO kysely_migration (name, timestamp) VALUES (?, ?)')
    .run(FUTURE_MIGRATION, new Date().toISOString());
}

async function refusalMessage(): Promise<string> {
  try {
    await runMigrations(database.db, databasePath);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('(newer database): expected a refusal | received: the hub would start');
}

describe('a database that a newer version migrated', () => {
  it('is refused with the version that updated it and the command that installs it', async () => {
    await runMigrations(database.db, databasePath);
    applyFutureMigration();
    await recordSchemaVersion(database.db, '9.8.7', FUTURE_MIGRATION);

    const message = await refusalMessage();

    expect(message).toContain('updated by version 9.8.7 of MangoStudio');
    expect(message).toContain(databasePath);
    expect(message).toContain(FUTURE_MIGRATION);
    expect(message).toContain('Install that version: ');
    expect(message).toContain('#database-copies-made-before-an-update');
  });

  it('names the last released version that used it, not a source checkout', async () => {
    await runMigrations(database.db, databasePath);
    applyFutureMigration();
    await recordSchemaVersion(database.db, '9.8.7', FUTURE_MIGRATION);
    await recordSchemaVersion(database.db, 'dev', FUTURE_MIGRATION);

    expect(await refusalMessage()).toContain('updated by version 9.8.7 of MangoStudio');
  });

  it('says so without inventing a version when none was recorded', async () => {
    await runMigrations(database.db, databasePath);
    applyFutureMigration();
    database.sqlite.exec('DROP TABLE hub_schema_versions');

    const message = await refusalMessage();

    expect(message).toContain('updated by another, newer version of MangoStudio');
    expect(message).toContain(`There is none in ${databaseCopiesDir(databasePath)}`);
  });

  it('points at the newest copy this version can open, and leaves the database alone', async () => {
    await migrateToPreviousVersion();
    await runMigrations(database.db, databasePath);
    const [usable] = await listDatabaseCopies(databasePath);
    applyFutureMigration();
    // Newer than the usable copy, and just as unreadable for this version as the database.
    await saveDatabaseCopy({ db: database.db, databasePath, version: '99.0.0' });
    await keepPendingCopies(databasePath);
    const executedBefore = await executedMigrations(database.db);

    expect(await refusalMessage()).toContain(`from before the update: ${usable}`);
    expect(await executedMigrations(database.db)).toEqual(executedBefore);
  });
});

describe('the copy saved before a migration', () => {
  it('holds the database as it was, private to its owner, and opens on its own', async () => {
    await migrateToPreviousVersion();

    await runMigrations(database.db, databasePath);

    const [path, ...others] = await listDatabaseCopies(databasePath);
    expect(others).toEqual([]);
    expect(warnings.join('\n')).toContain(`Saved a copy of the database`);
    expect(warnings.join('\n')).toContain(path as string);
    const copy = new SQLiteDatabase(path as string, { readonly: true });
    try {
      const names = copy.query('SELECT name FROM kysely_migration ORDER BY name').all();
      expect(names).toHaveLength(MIGRATION_NAMES.length - 1);
      expect(copy.query("SELECT email FROM user WHERE id = 'before-update'").get()).toEqual({
        email: 'before@example.test',
      });
    } finally {
      copy.close();
    }
    if (process.platform !== 'win32') {
      expect(statSync(path as string).mode & 0o777).toBe(0o600);
      expect(statSync(databaseCopiesDir(databasePath)).mode & 0o777).toBe(0o700);
    }
  });

  it('is not made for a new database, nor when nothing is pending', async () => {
    await runMigrations(database.db, databasePath);
    await runMigrations(database.db, databasePath);

    expect(existsSync(databaseCopiesDir(databasePath))).toBe(false);
  });

  it(`keeps the newest ${KEPT_DATABASE_COPIES}, and no file it did not make`, async () => {
    await runMigrations(database.db, databasePath);
    for (const [index, version] of ['1.0.0', '1.1.0', '1.2.0'].entries()) {
      const now = new Date(Date.UTC(2026, 0, 1 + index));
      await saveDatabaseCopy({ db: database.db, databasePath, version, now });
      await keepPendingCopies(databasePath);
      await Bun.sleep(10);
    }
    const mine = join(databaseCopiesDir(databasePath), 'my-own.sqlite');
    writeFileSync(mine, 'kept by hand');
    await saveDatabaseCopy({ db: database.db, databasePath, version: '1.3.0' });
    await keepPendingCopies(databasePath);

    const names = (await listDatabaseCopies(databasePath)).map((path) => path.split(/[\\/]/).pop());
    expect(names).toHaveLength(KEPT_DATABASE_COPIES);
    expect(names[0]).toStartWith('database.sqlite.before-1.3.0-');
    expect(names[1]).toStartWith('database.sqlite.before-1.2.0-');
    expect(existsSync(mine)).toBe(true);
  });

  it('replaces the copy of a start that died before its migrations committed', async () => {
    await runMigrations(database.db, databasePath);
    await saveDatabaseCopy({ db: database.db, databasePath, version: '1.0.0', now: new Date(0) });
    await saveDatabaseCopy({ db: database.db, databasePath, version: '1.0.0' });

    expect(readdirSync(databaseCopiesDir(databasePath))).toHaveLength(1);
    expect(await listDatabaseCopies(databasePath)).toEqual([]);
  });

  it('removes what a start killed during the copy left behind, its journal included', async () => {
    await runMigrations(database.db, databasePath);
    const copies = databaseCopiesDir(databasePath);
    mkdirSync(copies, { recursive: true });
    const partial = join(copies, 'database.sqlite.before-1.0.0-20260101T000000Z.sqlite.partial');
    writeFileSync(partial, 'half a copy');
    writeFileSync(`${partial}-journal`, 'journal of that copy');

    await saveDatabaseCopy({ db: database.db, databasePath, version: '1.1.0' });

    expect(readdirSync(copies)).toEqual([expect.stringMatching(/before-1\.1\.0-.*\.pending$/)]);
  });

  it('gets its final name on the next start when the hub died right after the commit', async () => {
    await runMigrations(database.db, databasePath);
    const { path } = await saveDatabaseCopy({ db: database.db, databasePath, version: '1.0.0' });

    await runMigrations(database.db, databasePath);

    expect(await listDatabaseCopies(databasePath)).toEqual([path]);
  });

  it('is refused with the missing space when the disk has too little', async () => {
    await runMigrations(database.db, databasePath);

    await expect(
      saveDatabaseCopy({
        db: database.db,
        databasePath,
        version: '1.0.0',
        freeBytes: () => Promise.resolve(1024 * 1024),
      })
    ).rejects.toThrow(/not enough disk space in .*: 1 MB free, \d+ MB needed/);
    expect(readdirSync(databaseCopiesDir(databasePath))).toEqual([]);
  });

  it('does not stop the update when it cannot be saved, and says what that costs', async () => {
    await migrateToPreviousVersion();
    // A file where the directory belongs: the copy fails, on every platform and as root too.
    writeFileSync(databaseCopiesDir(databasePath), '');

    await runMigrations(database.db, databasePath);

    expect((await executedMigrations(database.db)).at(-1)).toBe(LAST_MIGRATION);
    expect(warnings.join('\n')).toContain('WARNING: updating the database without a copy');
    expect(warnings.join('\n')).toContain('An older version of MangoStudio will not open');
  });
});

describe('the warning before a rollback', () => {
  it('names the version, the copies and the data that would be missing', async () => {
    await migrateToPreviousVersion();
    await recordSchemaVersion(database.db, '1.0.0', MIGRATION_NAMES.at(-2) as string);
    await runMigrations(database.db, databasePath);
    const [copy] = await listDatabaseCopies(databasePath);

    const warning = await rollbackDatabaseWarning(databasePath, '1.0.0');

    expect(warning).toContain('Version 1.0.0 cannot open it and will not start');
    expect(warning).toContain(copy as string);
    expect(warning).toContain('Chats and settings saved after a copy are not in it');
  });

  it('is not printed when that version used the database with its current schema', async () => {
    await runMigrations(database.db, databasePath);
    await recordSchemaVersion(database.db, '1.0.0', LAST_MIGRATION);

    expect(await rollbackDatabaseWarning(databasePath, '1.0.0')).toBeUndefined();
  });

  it('stays cautious about a version that never recorded itself', async () => {
    await runMigrations(database.db, databasePath);

    expect(await rollbackDatabaseWarning(databasePath, '0.1.0')).toContain(
      'version 0.1.0 may be unable to open the database'
    );
  });

  it('has nothing to say before the first database exists', async () => {
    expect(await rollbackDatabaseWarning(join(directory, 'absent.sqlite'), '1.0.0')).toBe(
      undefined
    );
  });
});
