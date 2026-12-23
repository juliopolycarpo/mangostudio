/**
 * Applies pending migrations and exits.
 * Run with: bun run src/db/migrate.ts
 */

import { runMigrations } from '../server/migrations';
import { closeDb } from './database';

await runMigrations();
console.warn('[migrate] All migrations applied successfully');
await closeDb();
