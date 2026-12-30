/**
 * What to tell a user whose database was migrated by a newer version than the one that runs,
 * or is about to run after a rollback. Nothing here changes the database or restores a copy.
 */

import { Database as SQLiteDatabase } from 'bun:sqlite';
import { existsSync } from 'node:fs';

import { Kysely } from 'kysely';

import { CliError } from '../cli/errors';
import { createBunSqliteDialect } from '../db/bun-sqlite-dialect';
import { allMigrations } from '../db/migrations';
import { databaseCopiesDir, listDatabaseCopies, newestCopyFor } from '../db/pre-migration-copy';
import {
  executedMigrations,
  readSchemaVersions,
  type SchemaVersion,
  versionThatKnows,
} from '../db/schema-versions';
import type { Database } from '../db/types';
import { getVersion, isDevelopmentVersion } from '../lib/config';
import { installVersionCommand } from '../modules/updates/application/install-version-command';

export const DATABASE_COPY_DOCS_URL =
  'https://github.com/juliopolycarpo/mangostudio/blob/main/docs/operations/backup.md#database-copies-made-before-an-update';

function versionLabel(version: string): string {
  return isDevelopmentVersion(version) ? 'a development build' : `version ${version}`;
}

/**
 * Throws when the database holds a migration this build does not have.
 * @example await refuseNewerDatabase(db, '/home/j/.mango/database.sqlite', await executedMigrations(db));
 */
export async function refuseNewerDatabase(
  db: Kysely<Database>,
  databasePath: string,
  executed: readonly string[]
): Promise<void> {
  const known = new Set(Object.keys(allMigrations));
  const unknown = executed.filter((name) => !known.has(name));
  if (unknown.length === 0) return;

  const version = versionThatKnows(await readSchemaVersions(db), unknown);
  const copy = await newestCopyFor(databasePath, known);
  throw new CliError(newerDatabaseMessage({ databasePath, version, unknown, copy }));
}

function newerDatabaseMessage(facts: {
  readonly databasePath: string;
  readonly version: string | undefined;
  readonly unknown: readonly string[];
  readonly copy: string | undefined;
}): string {
  const { databasePath, version, unknown, copy } = facts;
  const installable = version !== undefined && !isDevelopmentVersion(version);
  return [
    `the database was updated by ${version ? versionLabel(version) : 'another, newer version'} of MangoStudio, and this version (${getVersion()}) cannot open it.`,
    `  Database: ${databasePath}`,
    `  Unknown updates: ${unknown.join(', ')}`,
    'Nothing was changed. You can either:',
    installable
      ? `  - Install that version: ${installVersionCommand(version)}`
      : '  - Go back to the newer version that you used before.',
    copy
      ? `  - Put back the copy of the database from before the update: ${copy}\n    Chats and settings saved since then are not in it.`
      : `  - Put back an older copy of the database, if you have one. There is none in ${databaseCopiesDir(databasePath)}.`,
    `Steps: ${DATABASE_COPY_DOCS_URL}`,
  ].join('\n');
}

/** What the database says about the versions that used it, read without changing it. */
async function readDatabaseHistory(
  databasePath: string
): Promise<{ lastMigration: string | undefined; versions: SchemaVersion[] } | undefined> {
  if (databasePath === ':memory:' || !existsSync(databasePath)) return undefined;
  const db = new Kysely<Database>({
    dialect: createBunSqliteDialect(new SQLiteDatabase(databasePath, { readonly: true })),
  });
  try {
    return {
      lastMigration: (await executedMigrations(db)).at(-1),
      versions: await readSchemaVersions(db),
    };
  } finally {
    await db.destroy();
  }
}

/**
 * The warning to print before a rollback to `targetVersion`, or undefined when the database
 * shows that version can open it. A version that never recorded itself (one from before these
 * records) gets the cautious wording.
 * @example await rollbackDatabaseWarning('/home/j/.mango/database.sqlite', '1.8.0');
 */
export async function rollbackDatabaseWarning(
  databasePath: string,
  targetVersion: string
): Promise<string | undefined> {
  const history = await readDatabaseHistory(databasePath);
  if (!history?.lastMigration) return undefined;
  const target = history.versions.find(({ version }) => version === targetVersion);
  if (target?.lastMigration === history.lastMigration) return undefined;

  const copies = await listDatabaseCopies(databasePath);
  return [
    target
      ? `WARNING: the database was updated after version ${targetVersion} last used it. Version ${targetVersion} cannot open it and will not start.`
      : `WARNING: version ${targetVersion} may be unable to open the database, because nothing records that it used the current one. It will not start in that case.`,
    `  Database: ${databasePath}`,
    copies.length > 0
      ? `  Copies from before an update, newest first:\n${copies.map((copy) => `    ${copy}`).join('\n')}`
      : `  There is no copy from before an update in ${databaseCopiesDir(databasePath)}.`,
    '  A rollback does not touch the database and does not put a copy back. Chats and settings saved after a copy are not in it.',
    `  How to put a copy back: ${DATABASE_COPY_DOCS_URL}`,
  ].join('\n');
}
