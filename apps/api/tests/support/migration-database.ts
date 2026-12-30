/**
 * An in-memory database a test migrates step by step, to replay one migration
 * over rows written under the schema before it.
 */

import { Database as SQLiteDatabase } from 'bun:sqlite';
import { afterEach, beforeEach } from 'bun:test';

import { type CompiledQuery, Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';

import { createBunSqliteDialect } from '../../src/db/bun-sqlite-dialect';
import { allMigrations } from '../../src/db/migrations';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an older schema is not the shape `Database` describes.
type AnySchemaDatabase = Kysely<any>;

export interface MigrationDatabase {
  /** The database of the running test; a new one per test. */
  readonly db: AnySchemaDatabase;
  readonly sqlite: SQLiteDatabase;
  /** Every query sent through `db`, in order. Reset with `executed.length = 0`. */
  readonly executed: CompiledQuery[];
  /** Migrates up or down to `name` and throws the migration's own error. */
  migrateTo(name: string): Promise<void>;
  /**
   * The detail lines SQLite's planner reports for `query`. Plans on a fresh statement with the
   * query's own parameters, as the dialect prepares one per query: SQLite matches a partial index
   * against the bound value, so the plan depends on them and not only on the SQL text.
   */
  planOf(query: CompiledQuery): string[];
  /** The statement that created index `name`, or null when there is none. */
  indexSql(name: string): Promise<string | null>;
}

/**
 * Opens a database before each test of the enclosing scope and closes it afterwards.
 *
 * `from` migrates it there first. `foreignKeys` enforces them, as the hub's own connection does;
 * leave it off for a test that writes rows without their parents.
 *
 * @example
 * const replay = useMigrationDatabase({ from: '065_message_checkpoint_deltas' });
 * await replay.migrateTo('066_chat_search_text');
 */
export function useMigrationDatabase(
  options: { readonly from?: string; readonly foreignKeys?: boolean } = {}
): MigrationDatabase {
  let open: { readonly db: AnySchemaDatabase; readonly sqlite: SQLiteDatabase } | undefined;
  const executed: CompiledQuery[] = [];

  const current = () => {
    if (!open) {
      throw new Error(
        '(migration database): expected use inside a test or its hooks | received: none open'
      );
    }
    return open;
  };

  const migrateTo = async (name: string): Promise<void> => {
    const migrator = new Migrator({
      db: current().db,
      provider: { getMigrations: () => Promise.resolve(allMigrations) },
    });
    const { error } = await migrator.migrateTo(name);
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- The migration error is rethrown unchanged so the test observes the original failure.
    if (error) throw error;
  };

  beforeEach(async () => {
    const sqlite = new SQLiteDatabase(':memory:');
    if (options.foreignKeys) sqlite.exec('PRAGMA foreign_keys = ON;');
    executed.length = 0;
    const db: AnySchemaDatabase = new Kysely({
      dialect: createBunSqliteDialect(sqlite),
      log: (event) => {
        if (event.level === 'query') executed.push(event.query);
      },
    });
    open = { db, sqlite };
    if (options.from) await migrateTo(options.from);
  });

  afterEach(async () => {
    const closing = open;
    open = undefined;
    await closing?.db.destroy();
  });

  return {
    get db() {
      return current().db;
    },
    get sqlite() {
      return current().sqlite;
    },
    executed,
    migrateTo,
    planOf(query) {
      const statement = current().sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`);
      const rows = statement.all(...(query.parameters as never[])) as { detail: string }[];
      statement.finalize();
      return rows.map((row) => row.detail);
    },
    async indexSql(name) {
      const result = await sql<{
        sql: string;
      }>`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ${name}`.execute(
        current().db
      );
      return result.rows[0]?.sql ?? null;
    },
  };
}
