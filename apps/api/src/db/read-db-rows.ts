import { Database as SQLiteDatabase } from 'bun:sqlite';
import { existsSync } from 'node:fs';

import type { MangoConfig } from '../lib/config';

/**
 * Runs a read-only query against the SQLite file, returning [] on any failure
 * (missing file, absent table on a fresh install). It never creates or migrates
 * the database, so the CLI can call it before the hub has ever started.
 *
 * @example
 * readDbRows<{ id: string }>(config, 'SELECT id FROM user WHERE email = ?', [email]);
 */
export function readDbRows<T>(
  config: MangoConfig,
  query: string,
  parameters: readonly (string | null)[] = []
): T[] {
  const dbPath = config.database.path;
  if (dbPath === ':memory:' || !existsSync(dbPath)) return [];

  let db: SQLiteDatabase | null = null;
  try {
    db = new SQLiteDatabase(dbPath, { readonly: true });
    return db.query(query).all(...parameters) as unknown as T[];
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
