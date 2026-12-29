/**
 * Read persisted AppSettings for CLI commands without opening a Kysely session.
 * Mirrors doctor's readonly SQLite probes: never create or migrate the database.
 */

import {
  type AppSettings,
  DEFAULT_APP_SETTINGS,
  normalizeAppSettings,
} from '@mangostudio/shared/app-settings';

import { readDbRows } from '../db/read-db-rows';
import { loadConfig, type MangoConfig } from '../lib/config';
import { safeJsonParse } from '../lib/safe-parse';

/**
 * Returns the most recently updated `user_app_settings` row as AppSettings.
 * Falls back to defaults when the DB is missing, empty, or unreadable.
 */
export function readCliAppSettings(
  config: MangoConfig = loadConfig(),
  defaults: AppSettings = DEFAULT_APP_SETTINGS
): AppSettings {
  const rows = readDbRows<{ settingsJson: string }>(
    config,
    'SELECT settingsJson FROM user_app_settings ORDER BY updatedAt DESC LIMIT 1'
  );
  const parsed = safeJsonParse(rows[0]?.settingsJson);
  if (!parsed) return defaults;
  return normalizeAppSettings(parsed);
}
