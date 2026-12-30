/**
 * Which MangoStudio version last used a database, and with which schema.
 *
 * An older hub cannot read the migrations of a newer one: all it finds is an unknown name in
 * `kysely_migration`. This table lets it name the version that can open the database.
 *
 * The migration runner owns the table and creates it on its own, the way Kysely creates
 * `kysely_migration`. It is not a migration because a new migration is exactly what stops an
 * older version from opening the database.
 */

import { type Kysely, sql } from 'kysely';

import { isDevelopmentVersion } from '../lib/config';
import type { Database } from './types';

const SCHEMA_VERSIONS_TABLE = 'hub_schema_versions';
const KYSELY_MIGRATION_TABLE = 'kysely_migration';

/** One MangoStudio version that opened the database, and the last migration it knew. */
export interface SchemaVersion {
  readonly version: string;
  readonly lastMigration: string;
}

async function hasTable(db: Kysely<Database>, name: string): Promise<boolean> {
  const { rows } =
    await sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${name}`.execute(db);
  return rows.length > 0;
}

/** Names of the migrations the database holds, oldest first. Empty for a new database. */
export async function executedMigrations(db: Kysely<Database>): Promise<string[]> {
  if (!(await hasTable(db, KYSELY_MIGRATION_TABLE))) return [];
  const { rows } = await sql<{
    name: string;
  }>`SELECT name FROM kysely_migration ORDER BY name`.execute(db);
  return rows.map(({ name }) => name);
}

/**
 * Records that `version` opened the database with the schema that ends at `lastMigration`.
 * @example await recordSchemaVersion(db, '1.9.0', '072_carry_app_turn_settings_to_providers');
 */
export async function recordSchemaVersion(
  db: Kysely<Database>,
  version: string,
  lastMigration: string
): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS ${sql.table(SCHEMA_VERSIONS_TABLE)} (
      version TEXT PRIMARY KEY NOT NULL,
      lastMigration TEXT NOT NULL,
      openedAt INTEGER NOT NULL
    )`.execute(db);
  await sql`
    INSERT INTO ${sql.table(SCHEMA_VERSIONS_TABLE)} (version, lastMigration, openedAt)
    VALUES (${version}, ${lastMigration}, ${Date.now()})
    ON CONFLICT (version) DO UPDATE SET
      lastMigration = excluded.lastMigration, openedAt = excluded.openedAt
  `.execute(db);
}

/** The recorded versions, the most recent use first. Empty when none was ever recorded. */
export async function readSchemaVersions(db: Kysely<Database>): Promise<SchemaVersion[]> {
  if (!(await hasTable(db, SCHEMA_VERSIONS_TABLE))) return [];
  const { rows } = await sql<SchemaVersion>`
    SELECT version, lastMigration FROM ${sql.table(SCHEMA_VERSIONS_TABLE)}
    ORDER BY openedAt DESC, rowid DESC
  `.execute(db);
  return rows;
}

/**
 * The version to name as able to open a database that holds `unknownMigrations`: the last one
 * that used it with that schema. A release wins over a source checkout, which nobody can install.
 */
export function versionThatKnows(
  recorded: readonly SchemaVersion[],
  unknownMigrations: readonly string[]
): string | undefined {
  const newestUnknown = unknownMigrations.at(-1);
  const able = recorded.filter(({ lastMigration }) => lastMigration === newestUnknown);
  return (able.find(({ version }) => !isDevelopmentVersion(version)) ?? able[0])?.version;
}
