/**
 * Database migration runner executed before the server starts listening.
 */

import type { Kysely } from 'kysely';
import { type MigrationResult, Migrator } from 'kysely/migration';

import { acquireCaptureLock } from '../backup/capture-lock';
import { getDb } from '../db/database';
import { relaxDurability } from '../db/durability';
import { allMigrations } from '../db/migrations';
import { keepPendingCopies, saveDatabaseCopy } from '../db/pre-migration-copy';
import { executedMigrations, recordSchemaVersion } from '../db/schema-versions';
import type { Database } from '../db/types';
import { getConfig, getVersion } from '../lib/config';
import { refuseNewerDatabase } from './newer-database';
import { DATABASE_UPDATE_FINISHED, DATABASE_UPDATE_STARTED } from './start-log-markers';

function createMigrator(db: ReturnType<typeof getDb>): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(allMigrations) },
  });
}

/** Whether every migration of this build has run. Throws when a newer version's have too. */
async function isDatabaseReady(db: Kysely<Database>, path: string): Promise<boolean> {
  const executed = await executedMigrations(db);
  await refuseNewerDatabase(db, path, executed);
  const executedNames = new Set(executed);
  return Object.keys(allMigrations).every((name) => executedNames.has(name));
}

/**
 * Brings the database up to date for a command that reads or writes it without starting the
 * hub, including the first command on a machine where the hub never ran. It takes the lock the
 * hub holds while it runs, so an update never happens under a running hub. A database that is
 * already up to date needs no lock.
 * @example await prepareCliDatabase()
 */
export async function prepareCliDatabase(
  db = getDb(),
  path = getConfig().database.path
): Promise<void> {
  if (await isDatabaseReady(db, path)) return;
  let release: (() => Promise<void>) | undefined;
  try {
    if (path !== ':memory:') release = await acquireCaptureLock(path);
  } catch (error) {
    if (await isDatabaseReady(db, path)) return;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The database needs an upgrade. Stop the Hub and retry after any backup has finished. ${detail}`,
      { cause: error }
    );
  }

  try {
    await runMigrations(db, path);
  } finally {
    await release?.();
  }
}

/**
 * Migrate the database to the latest schema; exit(1) on failure. The pending
 * migrations run as one transaction (the Bun SQLite dialect reports transactional
 * DDL), so a failure, crash or power loss leaves the schema and the
 * `kysely_migration` rows exactly as they were before the batch. They run while
 * the connection still syncs every commit, and only then does it drop to
 * `synchronous = NORMAL`: at `FULL` the whole batch costs one fsync, and the
 * committed schema is on disk before the hub serves a request.
 *
 * A database that a newer version migrated is refused with a message that names that version.
 * An existing database is copied before its migrations run. The caller holds the capture lock
 * of `path`, because the copy is made and renamed under it.
 * // Usage: await runMigrations()
 */
export async function runMigrations(db = getDb(), path = getConfig().database.path): Promise<void> {
  const executed = await executedMigrations(db);
  await refuseNewerDatabase(db, path, executed);
  const persisted = path !== ':memory:';
  const executedNames = new Set(executed);
  const hasPending = Object.keys(allMigrations).some((name) => !executedNames.has(name));

  if (hasPending) {
    console.warn(DATABASE_UPDATE_STARTED);
    if (persisted && executed.length > 0) await copyBeforeMigrating(db, path);
  }
  const { error, results } = await createMigrator(db).migrateToLatest();
  reportMigrationResults(results, error !== undefined);

  if (error) {
    console.error('[migrate] Migration failed, batch rolled back:', error);
    process.exit(1);
  }
  if (persisted) await recordMigratedState(db, path);
  if (hasPending) console.warn(DATABASE_UPDATE_FINISHED);
  await relaxDurability(db);
}

/**
 * Saves the copy a user can go back to. A hub without room for one still starts: the
 * migrations are transactional, so the copy protects a later downgrade, not this upgrade.
 */
async function copyBeforeMigrating(db: Kysely<Database>, path: string): Promise<void> {
  try {
    const copy = await saveDatabaseCopy({ db, databasePath: path, version: getVersion() });
    console.warn(`[migrate] Saved a copy of the database from before this update: ${copy.path}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[migrate] WARNING: updating the database without a copy, because it could not be saved: ${reason}. An older version of MangoStudio will not open the updated database.`
    );
  }
}

/** Bookkeeping for a later downgrade. Its failure must not stop a hub whose schema is ready. */
async function recordMigratedState(db: Kysely<Database>, path: string): Promise<void> {
  try {
    await keepPendingCopies(path);
    const lastMigration = (await executedMigrations(db)).at(-1);
    if (lastMigration) await recordSchemaVersion(db, getVersion(), lastMigration);
  } catch (error) {
    console.warn('[migrate] Could not record which version updated the database:', error);
  }
}

/**
 * Print a per-migration success/failure line. When the batch failed, the migrations
 * Kysely reports as `Success` ran inside the transaction that was rolled back, so
 * they are reported as rolled back rather than applied.
 */
function reportMigrationResults(
  results: MigrationResult[] | undefined,
  batchFailed: boolean
): void {
  results?.forEach((it) => {
    if (it.status === 'Success') {
      console.warn(
        batchFailed
          ? `[migrate] ↩ "${it.migrationName}" rolled back with the batch`
          : `[migrate] ✓ "${it.migrationName}"`
      );
    } else if (it.status === 'Error') {
      console.error(`[migrate] ✗ "${it.migrationName}" failed`);
    }
  });
}
