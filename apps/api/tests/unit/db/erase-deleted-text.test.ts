import { Database as SQLiteDatabase } from 'bun:sqlite';
/** What `strings` would find in a real database file after rows were deleted. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sql } from 'kysely';

import { eraseDeletedText, requestTextErasure } from '../../../src/db/erase-deleted-text';
import { ObservedFileDatabase } from '../../support/observed-file-database';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

const DELETED = 'deleted-message';
const KEPT = 'kept-message';
const OVERWRITE_ONLY = { vacuumLimitBytes: 0 };

let directory: string;
let database: ObservedFileDatabase;

/** Bytes of the database file and its log that hold `text`. */
const copiesOf = (text: string) =>
  ['database.sqlite', 'database.sqlite-wal']
    .map((name) => readFileSync(join(directory, name)).toString('latin1').split(text).length - 1)
    .reduce((sum, count) => sum + count, 0);

const erasureTables = () =>
  database.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'deleted_text_erasure'").all();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'erase-deleted-text-'));
  database = new ObservedFileDatabase(directory);
  const { sqlite } = database;
  sqlite.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT, text TEXT)');
  const insert = sqlite.prepare('INSERT INTO notes VALUES (?, ?, ?)');
  // Several pages per row, in turns, so whole pages of both owners become free or stay.
  for (let row = 0; row < 200; row += 1) {
    const owner = row % 2 ? KEPT : DELETED;
    insert.run(`${row}`, owner, `${owner} `.repeat(1_000));
  }
  insert.finalize();
});

afterEach(async () => {
  await eraseDeletedText(database.db);
  await database.db.destroy();
  await removeFixtureDir({ role: 'erase-deleted-text', path: directory });
});

const deleteRows = () =>
  database.db.transaction().execute(async (trx) => {
    await sql`DELETE FROM notes WHERE owner = ${DELETED}`.execute(trx);
    await requestTextErasure(trx);
  });

const keptRows = () =>
  database.sqlite.query('SELECT rowid, id, text FROM notes ORDER BY rowid').all() as unknown[];

describe('eraseDeletedText', () => {
  it.each([
    ['a VACUUM', {}],
    ['overwriting the free pages of a large database', OVERWRITE_ONLY],
  ])('leaves no deleted text in the file or its log after %s', async (_method, options) => {
    await deleteRows();
    const kept = keptRows();
    expect(copiesOf(DELETED)).toBeGreaterThan(0);

    await eraseDeletedText(database.db, options);

    expect(copiesOf(DELETED)).toBe(0);
    expect(copiesOf(KEPT)).toBeGreaterThan(0);
    // Transcript cursors hold rowids, so the rows keep theirs.
    expect(keptRows()).toEqual(kept);
    expect(erasureTables()).toEqual([]);
  });

  it('does nothing when no deletion asked for it', async () => {
    database.sqlite.exec(`DELETE FROM notes WHERE owner = '${DELETED}'`);

    await eraseDeletedText(database.db);

    expect(copiesOf(DELETED)).toBeGreaterThan(0);
  });

  it('serves others between the steps', async () => {
    await deleteRows();
    let turns = 0;
    const timer = setInterval(() => (turns += 1), 0);

    await eraseDeletedText(database.db, OVERWRITE_ONLY);
    clearInterval(timer);

    expect(turns).toBeGreaterThan(0);
  });

  it('finishes at the next start what a stop cut short', async () => {
    await deleteRows();
    // A run had taken a page and did not come to give it back.
    database.sqlite.exec('INSERT INTO deleted_text_erasure (filler) VALUES (zeroblob(4000))');

    await eraseDeletedText(database.db, OVERWRITE_ONLY);

    expect(copiesOf(DELETED)).toBe(0);
    expect(erasureTables()).toEqual([]);
  });

  it('keeps the request while another process holds the log', async () => {
    await deleteRows();
    const reader = new SQLiteDatabase(join(directory, 'database.sqlite'), { readonly: true });
    reader.exec('BEGIN');
    reader.query('SELECT count(*) FROM notes').get();

    await eraseDeletedText(database.db, { checkpointRetryMs: 1 });
    expect(erasureTables()).toHaveLength(1);

    reader.exec('COMMIT');
    reader.close();
    await eraseDeletedText(database.db);
    expect(copiesOf(DELETED)).toBe(0);
    expect(erasureTables()).toEqual([]);
  });

  it('erases for two deletions that ask at the same time', async () => {
    await deleteRows();
    const first = eraseDeletedText(database.db, OVERWRITE_ONLY);
    await sql`DELETE FROM notes WHERE id = '1'`.execute(database.db);
    await requestTextErasure(database.db);

    await Promise.all([first, eraseDeletedText(database.db, OVERWRITE_ONLY)]);

    expect(copiesOf(DELETED)).toBe(0);
    expect(erasureTables()).toEqual([]);
  });
});
