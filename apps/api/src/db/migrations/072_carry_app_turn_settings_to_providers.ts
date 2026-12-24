import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

type JsonObject = Record<string, unknown>;

/** The four values that decided a default chat's turns from the app-level row. */
interface TurnSettings {
  thinkingEnabled: boolean;
  reasoningEffort: string;
  maxToolIterations: number;
  providerCompactionEnabled: boolean;
}

// The literals below are frozen on purpose: a migration must not change when an
// application constant does.
const APP_DEFAULTS: TurnSettings = {
  thinkingEnabled: false,
  reasoningEffort: 'medium',
  maxToolIterations: 1000,
  providerCompactionEnabled: true,
};

/** Weakest first, so the index compares two efforts. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const PROVIDER_DEFAULT_EFFORTS: Record<string, string> = {
  gemini: 'medium',
  openai: 'medium',
  'openai-compatible': 'medium',
  anthropic: 'medium',
  deepseek: 'high',
  cursor: 'medium',
  chatgpt: 'medium',
};

/**
 * Migration 072: carry the app-level turn settings over to the providers.
 *
 * Chats on a Default agent nobody saved used to run on the app-level thinking,
 * effort, tool iteration limit and compaction. They now run on the provider's
 * settings, so without this an upgrade would drop those choices.
 *
 * A provider the user never configured gets a row with the app-level values that
 * differ from the defaults. A provider row always stored every field, so it
 * cannot tell a choice from an untouched default; there the more restrictive
 * value wins, and no chat starts to think, or to loop longer, by itself.
 *
 * The app-level row is only read, so a release from before this one still finds
 * its values after a rollback, and running this again gives the same result.
 */
export const carryAppTurnSettingsToProviders: Migration = {
  async up(db): Promise<void> {
    const appRows = await db
      .selectFrom('user_app_settings')
      .select(['userId', 'settingsJson'])
      .execute();
    const providerRows = await db
      .selectFrom('user_provider_settings')
      .select(['id', 'userId', 'provider', 'settingsJson'])
      .execute();

    const appSettingsByUser = new Map<string, TurnSettings>();
    for (const row of appRows) {
      appSettingsByUser.set(row.userId, readAppTurnSettings(row.settingsJson));
    }

    const configured = new Set<string>();
    for (const row of providerRows) {
      configured.add(rowKey(row.userId, row.provider));
      const stored = parseObject(row.settingsJson);
      if (!stored || !(row.provider in PROVIDER_DEFAULT_EFFORTS)) continue;

      const app = appSettingsByUser.get(row.userId) ?? APP_DEFAULTS;
      const settingsJson = JSON.stringify(mergeTurnSettings(row.provider, stored, app));
      if (settingsJson === JSON.stringify(stored)) continue;
      await db
        .updateTable('user_provider_settings')
        .set({ settingsJson })
        .where('id', '=', row.id)
        .execute();
    }

    for (const [userId, app] of appSettingsByUser) {
      for (const provider of Object.keys(PROVIDER_DEFAULT_EFFORTS)) {
        if (configured.has(rowKey(userId, provider))) continue;
        await insertChoices(db, userId, provider, mergeTurnSettings(provider, {}, app));
      }
    }
  },

  async down(): Promise<void> {
    // No-op: the app-level row still holds what it held, and the replaced
    // provider values were not kept.
  },
};

async function insertChoices(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a migration runs on the schema of its own time, not on `Database`.
  db: Kysely<any>,
  userId: string,
  provider: string,
  choices: JsonObject
): Promise<void> {
  if (Object.keys(choices).length === 0) return;
  const now = Date.now();
  await db
    .insertInto('user_provider_settings')
    .values({
      id: crypto.randomUUID(),
      userId,
      provider,
      settingsJson: JSON.stringify(choices),
      createdAt: now,
      updatedAt: now,
    })
    .execute();
}

/** Overlays the merged values on `stored`, leaving out a default it did not hold. */
function mergeTurnSettings(provider: string, stored: JsonObject, app: TurnSettings): JsonObject {
  const merged: TurnSettings = {
    thinkingEnabled: app.thinkingEnabled && stored.thinkingEnabled !== false,
    reasoningEffort: mergeEffort(provider, stored.reasoningEffort, app.reasoningEffort),
    maxToolIterations: Math.min(readIterations(stored.maxToolIterations), app.maxToolIterations),
    providerCompactionEnabled:
      app.providerCompactionEnabled && stored.providerCompactionEnabled !== false,
  };

  const next = { ...stored };
  for (const [key, value] of Object.entries(merged)) {
    if (key in stored || value !== APP_DEFAULTS[key as keyof TurnSettings]) next[key] = value;
  }
  return next;
}

/**
 * The provider's own effort counts as a choice only when it is not that
 * provider's default. Even then a higher one than the app-level value never
 * reached a default chat, so taking it would raise the cost.
 */
function mergeEffort(provider: string, storedEffort: unknown, appEffort: string): string {
  if (!isEffort(storedEffort) || storedEffort === PROVIDER_DEFAULT_EFFORTS[provider]) {
    return appEffort;
  }
  return EFFORTS.indexOf(storedEffort) < EFFORTS.indexOf(appEffort) ? storedEffort : appEffort;
}

/** Reads the app-level row as the releases that used it did, falling back per field. */
function readAppTurnSettings(settingsJson: string): TurnSettings {
  const app = parseObject(settingsJson) ?? {};
  const context = isObject(app.contextSettings) ? app.contextSettings : {};
  return {
    thinkingEnabled: app.thinkingEnabled === true,
    reasoningEffort: isEffort(app.reasoningEffort)
      ? app.reasoningEffort
      : APP_DEFAULTS.reasoningEffort,
    maxToolIterations: readIterations(app.maxToolIterations),
    providerCompactionEnabled: context.providerCompactionEnabled !== false,
  };
}

function readIterations(value: unknown): number {
  if (typeof value !== 'number') return APP_DEFAULTS.maxToolIterations;
  return Math.min(1000, Math.max(1, Math.round(value)));
}

function isEffort(value: unknown): value is string {
  return typeof value === 'string' && EFFORTS.includes(value);
}

function rowKey(userId: string, provider: string): string {
  return JSON.stringify([userId, provider]);
}

function parseObject(value: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
