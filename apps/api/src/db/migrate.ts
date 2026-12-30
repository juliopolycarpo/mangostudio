/**
 * Applies pending migrations and exits.
 * Run with: bun run src/db/migrate.ts
 */

import { acquireCaptureLock } from '../backup/capture-lock';
import { getConfig } from '../lib/config';
import { runMigrations } from '../server/migrations';
import { closeDb } from './database';

const { path } = getConfig().database;
// The hub holds this lock while it runs, so this never migrates a database under it.
const release = path === ':memory:' ? undefined : await acquireCaptureLock(path);
await runMigrations();
console.warn('[migrate] All migrations applied successfully');
await closeDb();
await release?.();
