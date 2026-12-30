import type { Database } from 'bun:sqlite';

import { UpdateProviderRuntimeSettingsBodySchema } from '@mangostudio/shared/provider-settings';
import Value from 'typebox/value';

import { safeJsonParse } from '../lib/safe-parse';

/** Only inventoried portable tables retain rows; future tables fail closed. */
// `user_tool_settings` and `user_agent_settings` stay out: their free-form payloads can hold
// credentials.
const PORTABLE_TABLES = new Set([
  'user',
  'chats',
  'messages',
  // A turn running during the capture keeps its latest checkpoints here, not in `messages`.
  'message_checkpoint_deltas',
  'generated_images',
  'chat_attachments',
  'user_app_settings',
  'user_provider_settings',
  'product_operations',
  'user_skill_settings',
  'chat_todos',
  'file_checkpoints',
  'message_uncheckpointed_sources',
  'message_pending_writes',
  'user_tool_identities',
  'environments',
  'mcp_servers',
  // Tells an emptied hub from a new one, whose sign-up is open. Names no account.
  'account_deletions',
  'kysely_migration',
  'kysely_migration_lock',
]);

/** Switches, numbers and fixed choices, so no value can hold a credential. */
const PORTABLE_PROVIDER_FIELDS = [
  'thinkingEnabled',
  'reasoningEffort',
  'maxOutputTokens',
  'maxToolIterations',
  'providerCompactionEnabled',
  'promptCachePreference',
  'parallelToolCallsEnabled',
] as const satisfies ReadonlyArray<
  keyof (typeof UpdateProviderRuntimeSettingsBodySchema)['properties']
>;

export const BACKUP_EXCLUSIONS = [
  'OS keychain and vendor-managed credentials',
  'connector credentials and environment variables',
  'sessions, accounts, API keys, runtime pairing tokens and secret metadata',
  'runtime binaries, pointers, service state, caches, logs, audit and transient state',
  'symlinks, hard links, special files and names another system cannot store',
];

/**
 * Redact only a private copy. Deleted bytes can stay in its free pages, so the caller copies the
 * live rows out with VACUUM INTO before anything leaves the machine.
 */
export function redactBackupDatabase(db: Database, checkpoints: boolean): void {
  db.exec('PRAGMA foreign_keys=OFF; PRAGMA secure_delete=ON;');
  const tables = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (row) => row.name
    )
  );
  for (const table of tables) {
    if (!PORTABLE_TABLES.has(table) && !table.startsWith('sqlite_')) {
      db.exec(`DELETE FROM "${table.replaceAll('"', '""')}"`);
    }
  }
  // Opaque connection/launch parameters can embed credentials. Keep disabled metadata only.
  if (tables.has('environments')) db.exec("UPDATE environments SET configJson='{}', enabled=0");
  if (tables.has('mcp_servers'))
    db.exec(
      "UPDATE mcp_servers SET envJson='{}', argsJson='[]', command=NULL, url=NULL, enabled=0"
    );
  // A database the current hub has not started on yet keeps these here, not in `pending_removals`.
  // They name files and keychain entries of the machine the backup came from.
  const hasLeftovers = db.query(
    "SELECT 1 FROM pragma_table_info('account_deletions') WHERE name='leftoversJson'"
  );
  if (hasLeftovers.get()) db.exec('UPDATE account_deletions SET leftoversJson=NULL');
  if (tables.has('user_provider_settings')) redactProviderSettings(db);
  if (tables.has('chats'))
    db.exec('UPDATE chats SET lastProviderState=NULL, lastContextState=NULL');
  if (tables.has('messages')) db.exec('UPDATE messages SET providerState=NULL');
  // A checkpoint delta carries provider state too; without the key the fold keeps the
  // row's value, which is already null.
  if (tables.has('message_checkpoint_deltas')) {
    db.exec("UPDATE message_checkpoint_deltas SET delta=json_remove(delta, '$.providerState')");
  }
  // First-run settings refer to these receipts. Keep their identity and verdict,
  // but neither retain private result snapshots nor claim old work is still live.
  if (tables.has('product_operations')) {
    db.exec(`UPDATE product_operations
      SET result=NULL,
          state=CASE WHEN state IN ('accepted', 'running') THEN 'unresolved' ELSE state END`);
  }
  if (!checkpoints && tables.has('file_checkpoints')) db.exec('DELETE FROM file_checkpoints');
}

/** Keeps the known fields of each provider's settings while their values fit the schema. */
function redactProviderSettings(db: Database): void {
  const rows = db.query('SELECT id, settingsJson FROM user_provider_settings').all() as {
    id: string;
    settingsJson: string;
  }[];
  const update = db.query('UPDATE user_provider_settings SET settingsJson = ? WHERE id = ?');
  for (const row of rows) {
    const stored = safeJsonParse(row.settingsJson) as Record<string, unknown> | null;
    const kept = PORTABLE_PROVIDER_FIELDS.filter((field) =>
      Value.Check(UpdateProviderRuntimeSettingsBodySchema.properties[field], stored?.[field])
    ).map((field) => [field, stored?.[field]]);
    update.run(JSON.stringify(Object.fromEntries(kept)), row.id);
  }
}
