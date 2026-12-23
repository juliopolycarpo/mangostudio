import { Database as SQLiteDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_APP_SETTINGS, libraryLocationsFor } from '@mangostudio/shared/app-settings';
import { withLibraryLocations } from '@mangostudio/shared/test-utils';

import { readCliAppSettings } from '../../../src/cli/read-cli-app-settings';
import { makeMangoConfig } from '../../support/mango-config-fixture';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

describe('readCliAppSettings', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      removeFixtureDirSync({ role: 'read-cli-app-settings', path: dir });
    }
  });

  it('falls back to defaults when the database is missing', () => {
    const settings = readCliAppSettings(
      makeMangoConfig({ database: { path: '/no/such/db.sqlite' } })
    );
    expect(settings).toEqual(DEFAULT_APP_SETTINGS);
  });

  it('reads persisted libraryLocations from SQLite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-app-settings-'));
    dirs.push(dir);
    const dbPath = join(dir, 'db.sqlite');
    const persisted = withLibraryLocations(DEFAULT_APP_SETTINGS, 'default', {
      home: { 'mango-skills': true, 'agents-skills': true, 'claude-skills': true },
      workspace: {},
    });

    const db = new SQLiteDatabase(dbPath);
    db.run(
      `CREATE TABLE user_app_settings (
        id TEXT PRIMARY KEY,
        userId TEXT NOT NULL,
        settingsJson TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`
    );
    db.run(
      'INSERT INTO user_app_settings (id, userId, settingsJson, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
      ['row-1', 'user-1', JSON.stringify(persisted), Date.now(), Date.now()]
    );
    db.close();

    const settings = readCliAppSettings(makeMangoConfig({ database: { path: dbPath } }));
    const locations = libraryLocationsFor(settings).home;
    expect(locations['agents-skills']).toBe(true);
    expect(locations['claude-skills']).toBe(true);
  });

  it('selects the most recently updated settings row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-app-settings-'));
    dirs.push(dir);
    const dbPath = join(dir, 'db.sqlite');
    const older = withLibraryLocations(DEFAULT_APP_SETTINGS, 'default', {
      home: { 'mango-skills': true, 'agents-skills': false },
      workspace: {},
    });
    const newer = withLibraryLocations(DEFAULT_APP_SETTINGS, 'default', {
      home: { 'mango-skills': true, 'agents-skills': true },
      workspace: {},
    });

    const db = new SQLiteDatabase(dbPath);
    db.run(
      `CREATE TABLE user_app_settings (
        id TEXT PRIMARY KEY,
        userId TEXT NOT NULL,
        settingsJson TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`
    );
    db.run(
      'INSERT INTO user_app_settings (id, userId, settingsJson, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
      ['old', 'user-old', JSON.stringify(older), 1, 10]
    );
    db.run(
      'INSERT INTO user_app_settings (id, userId, settingsJson, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
      ['new', 'user-new', JSON.stringify(newer), 2, 20]
    );
    db.close();

    const locations = libraryLocationsFor(
      readCliAppSettings(makeMangoConfig({ database: { path: dbPath } }))
    ).home;
    expect(locations['agents-skills']).toBe(true);
  });
});
