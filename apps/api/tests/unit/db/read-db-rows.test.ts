import { Database as SQLiteDatabase } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readDbRows } from '../../../src/db/read-db-rows';
import type { MangoConfig } from '../../../src/lib/config';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'read-db-rows-'));
  const db = new SQLiteDatabase(join(tempDir, 'rows.db'));
  db.run('CREATE TABLE fruit (name TEXT)');
  db.run("INSERT INTO fruit VALUES ('mango'), ('papaya')");
  db.close();
});

afterAll(() => {
  removeFixtureDirSync({ role: 'read-db-rows', path: tempDir });
});

function configFor(path: string): MangoConfig {
  return { database: { path } } as MangoConfig;
}

describe('readDbRows', () => {
  it('returns the rows, with and without parameters', () => {
    const config = configFor(join(tempDir, 'rows.db'));

    expect(readDbRows(config, 'SELECT name FROM fruit ORDER BY name')).toEqual([
      { name: 'mango' },
      { name: 'papaya' },
    ]);
    expect(readDbRows(config, 'SELECT name FROM fruit WHERE name = ?', ['mango'])).toEqual([
      { name: 'mango' },
    ]);
  });

  it('answers [] for a failing query', () => {
    expect(readDbRows(configFor(join(tempDir, 'rows.db')), 'SELECT * FROM missing')).toEqual([]);
  });

  it('answers [] for a missing file without creating it', () => {
    const path = join(tempDir, 'absent.db');

    expect(readDbRows(configFor(path), 'SELECT 1')).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });
});
