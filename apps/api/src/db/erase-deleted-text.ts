/**
 * Overwrites what deleted rows leave in the database file.
 *
 * SQLite marks the space of a deleted row as free and writes over it only when it needs the
 * space, so `strings` finds a deleted chat for months. `secure_delete = FAST`
 * (`applyConnectionPragmas`) zeroes a row on a page that is written anyway, but not a page that
 * becomes free as a whole, and a page SQLite reorganised can keep an older copy of a row.
 *
 * `VACUUM` writes a file without any of it, but holds the only connection for as long as it
 * takes, about 13 ms per MB on an SSD. So it runs up to {@link VACUUM_LIMIT_BYTES}. In a larger
 * database only the free pages are overwritten, a megabyte at a time with the hub serving in
 * between, and the copies on reorganised pages stay until somebody runs `VACUUM`
 * (docs/operations/deployment.md says so).
 *
 * A request is a row of {@link ERASURE_TABLE}, a table that exists only while one is open. It
 * commits with the deletion, so the next start finishes what a crash cut short.
 */

import { type Kysely, sql } from 'kysely';

import { createDiagnosticLogger } from '../lib/logger';
import type { Database } from './types';

const logger = createDiagnosticLogger('db');

/** Rows without `filler` are requests; the others hold free pages while they are overwritten. */
const ERASURE_TABLE = sql.table('deleted_text_erasure');

/** Keeps the pause of a `VACUUM` under about two seconds. */
const VACUUM_LIMIT_BYTES = 128 * 1024 * 1024;
const PAGES_PER_STEP = 256;
/** Another process that reads the database, such as `mangostudio doctor`, holds the log briefly. */
const CHECKPOINT_ATTEMPTS = 5;

export interface EraseOptions {
  /** Above this many bytes in use, only the free pages are overwritten. */
  readonly vacuumLimitBytes?: number;
  readonly checkpointRetryMs?: number;
}

/** Asks for the erasure. Call it in the transaction that deletes the rows. */
export async function requestTextErasure(trx: Kysely<Database>): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS ${ERASURE_TABLE} (id INTEGER PRIMARY KEY, filler BLOB)`.execute(
    trx
  );
  await sql`INSERT INTO ${ERASURE_TABLE} (filler) VALUES (NULL)`.execute(trx);
}

async function readPragma(db: Kysely<Database>, name: string): Promise<number> {
  const { rows } = await sql<Record<string, number>>`PRAGMA ${sql.raw(name)}`.execute(db);
  const value = Object.values(rows[0] ?? {})[0];
  if (typeof value !== 'number') {
    throw new Error(`(PRAGMA ${name}): expected a number | received: ${String(value)}`);
  }
  return value;
}

async function erasureIds(db: Kysely<Database>, kind: 'request' | 'filler'): Promise<number[]> {
  const table = await sql`SELECT 1 FROM sqlite_master WHERE name = 'deleted_text_erasure'`.execute(
    db
  );
  if (table.rows.length === 0) return [];
  const { rows } = await sql<{ id: number }>`
    SELECT id FROM ${ERASURE_TABLE} WHERE (filler IS NULL) = ${kind === 'request' ? 1 : 0}
  `.execute(db);
  return rows.map(({ id }) => id);
}

/** One row at a time: each frees up to a step of pages. */
async function removeFillers(db: Kysely<Database>): Promise<void> {
  for (const id of await erasureIds(db, 'filler')) {
    await sql`DELETE FROM ${ERASURE_TABLE} WHERE id = ${id}`.execute(db);
    await Bun.sleep(0);
  }
}

/** Takes every free page into a row of zeros. Returns how many pages were free. */
async function overwriteFreePages(db: Kysely<Database>, pageSize: number): Promise<number> {
  let overwritten = 0;
  let free = await readPragma(db, 'freelist_count');
  while (free > 0) {
    const pages = Math.min(free, PAGES_PER_STEP);
    await sql`INSERT INTO ${ERASURE_TABLE} (filler) VALUES (zeroblob(${pages * pageSize}))`.execute(
      db
    );
    overwritten += pages;
    free = await readPragma(db, 'freelist_count');
    // The driver answers in microtasks, so without this no request would be served meanwhile.
    await Bun.sleep(0);
  }
  return overwritten;
}

/** The old pages stay in the database file, and older text in the log, until this succeeds. */
async function emptyWriteAheadLog(db: Kysely<Database>, retryMs: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const { rows } = await sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`.execute(db);
    if (!rows[0]?.busy) return;
    if (attempt === CHECKPOINT_ATTEMPTS) {
      throw new Error(
        `(wal_checkpoint): expected an empty write-ahead log | received: busy ${attempt} times`
      );
    }
    await Bun.sleep(retryMs);
  }
}

async function eraseRequested(
  db: Kysely<Database>,
  { vacuumLimitBytes = VACUUM_LIMIT_BYTES, checkpointRetryMs = 1_000 }: EraseOptions
): Promise<void> {
  const requests = await erasureIds(db, 'request');
  if (requests.length === 0) return;
  const startedAt = performance.now();
  // What a run that was cut short had taken.
  await removeFillers(db);
  const pageSize = await readPragma(db, 'page_size');
  const usedBytes =
    ((await readPragma(db, 'page_count')) - (await readPragma(db, 'freelist_count'))) * pageSize;

  const isVacuumed = usedBytes <= vacuumLimitBytes;
  if (isVacuumed) await sql`VACUUM`.execute(db);
  else {
    await overwriteFreePages(db, pageSize);
    await removeFillers(db);
  }
  await emptyWriteAheadLog(db, checkpointRetryMs);

  await db.transaction().execute(async (trx) => {
    await sql`DELETE FROM ${ERASURE_TABLE} WHERE id IN (${sql.join(requests)})`.execute(trx);
    // An account deleted meanwhile has its own request.
    if ((await erasureIds(trx, 'request')).length === 0) {
      await sql`DROP TABLE ${ERASURE_TABLE}`.execute(trx);
    }
  });
  logger.info('deleted_text_erased', {
    method: isVacuumed ? 'vacuum' : 'free-pages',
    usedBytes,
    durationMs: Math.round(performance.now() - startedAt),
  });
}

/** One run at a time: two would remove each other's fillers. */
let lastRun: Promise<void> = Promise.resolve();

/**
 * Does what {@link requestTextErasure} asked for, if anything. Never rejects: a failure is
 * logged, and the request stays for the next deletion or start.
 *
 * @example
 * void eraseDeletedText(getDb());
 */
export function eraseDeletedText(db: Kysely<Database>, options: EraseOptions = {}): Promise<void> {
  lastRun = lastRun.then(() =>
    eraseRequested(db, options).catch((error: unknown) => {
      logger.warn('deleted_text_not_erased_yet', {
        error: error instanceof Error ? error.message : String(error),
      });
    })
  );
  return lastRun;
}
