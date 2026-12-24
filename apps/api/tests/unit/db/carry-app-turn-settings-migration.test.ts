/**
 * Migration 072 moves the app-level thinking, effort, tool iteration limit and
 * compaction, which used to decide a default chat's turns, to the provider rows
 * that decide them now.
 */

import { Database as SQLiteDatabase } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';

import { redactBackupDatabase } from '../../../src/backup/privacy';
import { createBunSqliteDialect } from '../../../src/db/bun-sqlite-dialect';
import { allMigrations } from '../../../src/db/migrations';
import { carryAppTurnSettingsToProviders } from '../../../src/db/migrations/072_carry_app_turn_settings_to_providers';
import type { Database } from '../../../src/db/types';

const BEFORE = '071_system_install_owner';
const TARGET = '072_carry_app_turn_settings_to_providers';

const ALL_PROVIDERS = [
  'anthropic',
  'chatgpt',
  'cursor',
  'deepseek',
  'gemini',
  'openai',
  'openai-compatible',
];

/** What an app-level row held when nobody had touched the four settings. */
const UNTOUCHED_APP = {
  thinkingEnabled: false,
  reasoningEffort: 'medium',
  maxToolIterations: 1000,
  contextSettings: { warningThreshold: 0.7, providerCompactionEnabled: true },
};

/** What saving any field on a provider page stored for the other ones. */
const UNTOUCHED_PROVIDER = {
  thinkingEnabled: true,
  reasoningEffort: 'medium',
  maxToolIterations: 1000,
  providerCompactionEnabled: true,
};

let sqlite: SQLiteDatabase;
let db: Kysely<Database>;

async function migrateTo(name: string): Promise<void> {
  const migrator = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(allMigrations) },
  });
  const { error } = await migrator.migrateTo(name);
  if (error) throw new Error(`Migrating to ${name} failed.`, { cause: error });
}

async function storeApp(userId: string, settings: object | string): Promise<void> {
  await db
    .insertInto('user_app_settings')
    .values({ id: `app-${userId}`, userId, settingsJson: toJson(settings), ...TIMESTAMPS })
    .execute();
}

async function storeProvider(
  userId: string,
  provider: string,
  settings: object | string
): Promise<void> {
  await db
    .insertInto('user_provider_settings')
    .values({
      id: `${provider}-${userId}`,
      userId,
      provider,
      settingsJson: toJson(settings),
      ...TIMESTAMPS,
    })
    .execute();
}

const TIMESTAMPS = { createdAt: 1, updatedAt: 1 };

function toJson(settings: object | string): string {
  return typeof settings === 'string' ? settings : JSON.stringify(settings);
}

/** Raw stored JSON by provider, so a test sees which fields a row holds. */
async function storedProviders(userId: string): Promise<Record<string, string>> {
  const rows = await db
    .selectFrom('user_provider_settings')
    .select(['provider', 'settingsJson'])
    .where('userId', '=', userId)
    .orderBy('provider')
    .execute();
  return Object.fromEntries(rows.map((row) => [row.provider, row.settingsJson]));
}

async function storedProvider(userId: string, provider: string): Promise<unknown> {
  const settingsJson = (await storedProviders(userId))[provider];
  if (settingsJson === undefined) {
    throw new Error(`Expected a stored row for "${provider}" of "${userId}", found none.`);
  }
  return JSON.parse(settingsJson);
}

beforeEach(async () => {
  sqlite = new SQLiteDatabase(':memory:');
  db = new Kysely<Database>({ dialect: createBunSqliteDialect(sqlite) });
  await migrateTo(BEFORE);
});

afterEach(async () => {
  await db.destroy();
});

describe('072_carry_app_turn_settings_to_providers', () => {
  it('writes nothing when no user stored settings', async () => {
    await migrateTo(TARGET);

    expect(await db.selectFrom('user_provider_settings').selectAll().execute()).toEqual([]);
  });

  it('writes nothing for app-level values left at their defaults', async () => {
    await storeApp('defaults', UNTOUCHED_APP);
    await storeApp('absent', { globalImageQuality: '2K' });

    await migrateTo(TARGET);

    expect(await storedProviders('defaults')).toEqual({});
    expect(await storedProviders('absent')).toEqual({});
  });

  it.each([
    ['thinking', { thinkingEnabled: true }, { thinkingEnabled: true }],
    ['effort', { reasoningEffort: 'xhigh' }, { reasoningEffort: 'xhigh' }],
    ['the iteration limit', { maxToolIterations: 5 }, { maxToolIterations: 5 }],
    [
      'compaction off',
      { contextSettings: { providerCompactionEnabled: false } },
      { providerCompactionEnabled: false },
    ],
  ])('gives every provider without a row only the chosen %s', async (_name, choice, expected) => {
    await storeApp('user', { ...UNTOUCHED_APP, ...choice });

    await migrateTo(TARGET);

    const stored = await storedProviders('user');
    expect(Object.keys(stored)).toEqual(ALL_PROVIDERS);
    expect(Object.values(stored).map((json): unknown => JSON.parse(json))).toEqual(
      ALL_PROVIDERS.map(() => expected)
    );
  });

  it('reads invalid app-level values as the releases that used them did', async () => {
    await storeApp('invalid', {
      thinkingEnabled: 'yes',
      reasoningEffort: 'extreme',
      maxToolIterations: '5',
      contextSettings: { providerCompactionEnabled: 'no' },
    });
    await storeApp('out-of-range', { maxToolIterations: -3 });

    await migrateTo(TARGET);

    expect(await storedProviders('invalid')).toEqual({});
    expect(await storedProvider('out-of-range', 'gemini')).toEqual({ maxToolIterations: 1 });
  });

  it.each([
    // [app-level, provider, merged]
    [false, true, false],
    [true, true, true],
    [true, false, false],
    [false, false, false],
  ])('keeps thinking on only if both had it on: app %p, provider %p', async (app, own, merged) => {
    await storeApp('user', { ...UNTOUCHED_APP, thinkingEnabled: app });
    await storeProvider('user', 'gemini', { ...UNTOUCHED_PROVIDER, thinkingEnabled: own });

    await migrateTo(TARGET);

    expect(await storedProvider('user', 'gemini')).toEqual({
      ...UNTOUCHED_PROVIDER,
      thinkingEnabled: merged,
    });
  });

  it.each([
    [false, true, false],
    [true, true, true],
    [true, false, false],
  ])(
    'keeps compaction on only if both had it on: app %p, provider %p',
    async (app, own, merged) => {
      await storeApp('user', {
        ...UNTOUCHED_APP,
        contextSettings: { providerCompactionEnabled: app },
      });
      await storeProvider('user', 'openai', {
        ...UNTOUCHED_PROVIDER,
        providerCompactionEnabled: own,
      });

      await migrateTo(TARGET);

      expect(await storedProvider('user', 'openai')).toMatchObject({
        providerCompactionEnabled: merged,
      });
    }
  );

  it.each([
    [5, 1000, 5],
    [1000, 7, 7],
    [20, 7, 7],
  ])('takes the lower iteration limit: app %p, provider %p', async (app, own, merged) => {
    await storeApp('user', { ...UNTOUCHED_APP, maxToolIterations: app });
    await storeProvider('user', 'openai', { ...UNTOUCHED_PROVIDER, maxToolIterations: own });

    await migrateTo(TARGET);

    expect(await storedProvider('user', 'openai')).toMatchObject({ maxToolIterations: merged });
  });

  it.each([
    // An untouched provider effort is no choice, so the app-level one applies.
    ['openai', 'high', 'medium', 'high'],
    ['openai', 'low', 'medium', 'low'],
    ['deepseek', 'max', 'high', 'max'],
    // A lower provider effort is a restriction, and survives.
    ['openai', 'high', 'low', 'low'],
    // A higher one never reached a default chat: taking it would raise the cost.
    ['openai', 'medium', 'xhigh', 'medium'],
    ['deepseek', 'medium', 'max', 'medium'],
  ])('merges effort for %s: app %s, provider %s', async (provider, app, own, merged) => {
    await storeApp('user', { ...UNTOUCHED_APP, reasoningEffort: app });
    await storeProvider('user', provider, { ...UNTOUCHED_PROVIDER, reasoningEffort: own });

    await migrateTo(TARGET);

    expect(await storedProvider('user', provider)).toMatchObject({ reasoningEffort: merged });
  });

  it('uses the app-level defaults for a user who only has provider rows', async () => {
    await storeProvider('user', 'anthropic', {
      ...UNTOUCHED_PROVIDER,
      provider: 'anthropic',
      maxToolIterations: 9,
      maxOutputTokens: 4096,
      promptCachePreference: 'off',
    });

    await migrateTo(TARGET);

    expect(await storedProviders('user')).toEqual({
      anthropic: JSON.stringify({
        ...UNTOUCHED_PROVIDER,
        thinkingEnabled: false,
        provider: 'anthropic',
        maxToolIterations: 9,
        maxOutputTokens: 4096,
        promptCachePreference: 'off',
      }),
    });
  });

  it('leaves an unreadable provider row and an unknown provider alone', async () => {
    await storeApp('user', { ...UNTOUCHED_APP, maxToolIterations: 5 });
    await storeProvider('user', 'gemini', '{broken');
    await storeProvider('user', 'openai', '[]');
    await storeProvider('user', 'removed-vendor', UNTOUCHED_PROVIDER);

    await migrateTo(TARGET);

    expect(await storedProviders('user')).toMatchObject({
      gemini: '{broken',
      openai: '[]',
      'removed-vendor': JSON.stringify(UNTOUCHED_PROVIDER),
      anthropic: JSON.stringify({ maxToolIterations: 5 }),
    });
  });

  it('reads an unreadable app-level row as the defaults and does not rewrite it', async () => {
    await storeApp('user', '{broken');
    await storeProvider('user', 'gemini', UNTOUCHED_PROVIDER);

    await migrateTo(TARGET);

    expect(await storedProviders('user')).toEqual({
      gemini: JSON.stringify({ ...UNTOUCHED_PROVIDER, thinkingEnabled: false }),
    });
    expect(await db.selectFrom('user_app_settings').select('settingsJson').execute()).toEqual([
      { settingsJson: '{broken' },
    ]);
  });

  it("applies each user's own values", async () => {
    await storeApp('thinks', { ...UNTOUCHED_APP, thinkingEnabled: true });
    await storeApp('limits', { ...UNTOUCHED_APP, maxToolIterations: 3 });
    await storeProvider('thinks', 'gemini', UNTOUCHED_PROVIDER);
    await storeProvider('limits', 'gemini', UNTOUCHED_PROVIDER);

    await migrateTo(TARGET);

    expect(await storedProvider('thinks', 'gemini')).toEqual(UNTOUCHED_PROVIDER);
    expect(await storedProvider('limits', 'gemini')).toEqual({
      ...UNTOUCHED_PROVIDER,
      thinkingEnabled: false,
      maxToolIterations: 3,
    });
    expect(await storedProvider('thinks', 'openai')).toEqual({ thinkingEnabled: true });
    expect(await storedProvider('limits', 'openai')).toEqual({ maxToolIterations: 3 });
  });

  it('gives the same rows when run again, and after a rollback', async () => {
    await storeApp('user', {
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxToolIterations: 5,
      contextSettings: { providerCompactionEnabled: false },
    });
    await storeProvider('user', 'gemini', { ...UNTOUCHED_PROVIDER, reasoningEffort: 'low' });
    await storeProvider('user', 'openai', UNTOUCHED_PROVIDER);
    await migrateTo(TARGET);
    const migrated = await storedProviders('user');

    await carryAppTurnSettingsToProviders.up(db);
    expect(await storedProviders('user')).toEqual(migrated);

    await migrateTo(BEFORE);
    expect(await storedProviders('user')).toEqual(migrated);
    await migrateTo(TARGET);
    expect(await storedProviders('user')).toEqual(migrated);
  });

  // A backup drops the provider rows and keeps the app-level row and the
  // migration ledger, so an older one still has this migration pending.
  it('carries the app-level choices of a backup taken before it', async () => {
    await storeApp('user', { ...UNTOUCHED_APP, maxToolIterations: 5 });
    await storeProvider('user', 'gemini', UNTOUCHED_PROVIDER);
    redactBackupDatabase(sqlite, true);
    expect(await storedProviders('user')).toEqual({});

    await migrateTo(TARGET);

    expect(await storedProvider('user', 'gemini')).toEqual({ maxToolIterations: 5 });
  });
});
