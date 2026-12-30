import type { Database, SQLQueryBindings } from 'bun:sqlite';

import {
  type DatabaseConnection,
  type DialectAdapter,
  type Driver,
  SqliteAdapter,
  SqliteDialect,
  type SqliteDialectConfig,
  SqliteDriver,
} from 'kysely';

/**
 * Kysely's stock SQLite adapter reports `supportsTransactionalDdl = false`, so its
 * `Migrator` runs every migration statement in autocommit: one fsync per statement
 * at `synchronous = FULL`, and a crash can leave DDL applied without its
 * `kysely_migration` row. SQLite does support transactional DDL, so this adapter
 * says so, and `migrateToLatest` then applies the whole pending batch, bookkeeping
 * rows included, in one transaction that commits in full or not at all.
 *
 * A migration therefore must reach the database only through the `db` it is given:
 * the driver serialises one connection, and a second handle (`getDb()`, a raw
 * `bun:sqlite` handle) would wait on the connection the batch holds. It also must
 * not toggle `PRAGMA foreign_keys` or `synchronous`, which SQLite ignores inside a
 * transaction, or run `VACUUM`, which it refuses there.
 */
class TransactionalDdlSqliteAdapter extends SqliteAdapter {
  override get supportsTransactionalDdl(): boolean {
    return true;
  }
}

/**
 * SQLite ends a transaction itself on some errors (`SQLITE_FULL`, `SQLITE_IOERR`,
 * `SQLITE_NOMEM`). Kysely's `ROLLBACK` would then fail with "no transaction is active" and
 * replace the error that says what went wrong.
 */
class BunSqliteDriver extends SqliteDriver {
  readonly #sqlite: Database;

  constructor(config: SqliteDialectConfig, sqlite: Database) {
    super(config);
    this.#sqlite = sqlite;
  }

  override async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    if (this.#sqlite.inTransaction) await super.rollbackTransaction(connection);
  }
}

/**
 * The stock SQLite dialect with {@link TransactionalDdlSqliteAdapter} and
 * {@link BunSqliteDriver} swapped in.
 */
class BunSqliteDialect extends SqliteDialect {
  readonly #config: SqliteDialectConfig;
  readonly #sqlite: Database;

  constructor(config: SqliteDialectConfig, sqlite: Database) {
    super(config);
    this.#config = config;
    this.#sqlite = sqlite;
  }

  override createDriver(): Driver {
    return new BunSqliteDriver(this.#config, this.#sqlite);
  }

  override createAdapter(): DialectAdapter {
    return new TransactionalDdlSqliteAdapter();
  }
}

/**
 * Adapt Bun statements to Kysely's SQLite driver, which owns transaction locking.
 * Destroying the Kysely instance closes the supplied database. Every Kysely built
 * from this dialect migrates in one transaction (see {@link TransactionalDdlSqliteAdapter}).
 *
 * @example
 * const db = new Kysely<AppDatabase>({ dialect: createBunSqliteDialect(sqlite) });
 */
export function createBunSqliteDialect(sqlite: Database): SqliteDialect {
  return new BunSqliteDialect(
    {
      database: {
        // Finalize prepared statements so the database file is released on destroy.
        close: () => sqlite.close(true),
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columnNames.length > 0,
            // Kysely exposes bindings as unknown; Bun validates their SQLite types.
            all: (parameters) => statement.all(...(parameters as SQLQueryBindings[])),
            run: (parameters) => statement.run(...(parameters as SQLQueryBindings[])),
            iterate: (parameters) => statement.iterate(...(parameters as SQLQueryBindings[])),
          };
        },
      },
    },
    sqlite
  );
}
