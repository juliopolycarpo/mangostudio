import type { AgentProfile, BuiltInAgentId, StoredAgentProfile } from '@mangostudio/shared/agents';
import { AgentProfileSchema, isAgentId } from '@mangostudio/shared/agents';
import type { Kysely } from 'kysely';
import Value from 'typebox/value';

import type { Database, UserAgentSettingsSelect } from '../../../db/types';
import { safeJsonParse } from '../../../lib/safe-parse';
import { generateId } from '../../../utils/id';
import {
  agentContentRevision,
  assertAgentRevision,
  normalizeAgentProfile,
  staleAgentError,
} from '../domain/agent-profile';

/** The revision of a built-in agent nobody saved. */
export const UNSAVED_AGENT_REVISION = '"absent"';

/** A built-in agent's row: its revision, and the profile in it when it is still readable. */
export interface SavedBuiltInAgent {
  readonly profile: AgentProfile | undefined;
  readonly revision: string;
}

export async function getSavedBuiltInAgentSettings(
  db: Kysely<Database>,
  userId: string,
  agentId: BuiltInAgentId
): Promise<SavedBuiltInAgent | undefined> {
  const row = await readAgentSettingsRow(db, userId, agentId);
  return row && toSavedBuiltInAgent(row);
}

function readAgentSettingsRow(db: Kysely<Database>, userId: string, agentId: BuiltInAgentId) {
  return db
    .selectFrom('user_agent_settings')
    .select(['settingsJson'])
    .where('userId', '=', userId)
    .where('agentId', '=', agentId)
    .executeTakeFirst();
}

function toSavedBuiltInAgent(
  row: Pick<UserAgentSettingsSelect, 'settingsJson'>
): SavedBuiltInAgent {
  return { profile: parseAgentSettingsRow(row), revision: agentContentRevision(row.settingsJson) };
}

export async function listSavedBuiltInAgentSettings(
  db: Kysely<Database>,
  userId: string
): Promise<Map<BuiltInAgentId, SavedBuiltInAgent>> {
  const rows = await db
    .selectFrom('user_agent_settings')
    .select(['agentId', 'settingsJson'])
    .where('userId', '=', userId)
    .execute();

  const settings = new Map<BuiltInAgentId, SavedBuiltInAgent>();
  for (const row of rows) {
    if (row.agentId !== 'default' && row.agentId !== 'explore') continue;
    settings.set(row.agentId, toSavedBuiltInAgent(row));
  }

  return settings;
}

/**
 * Stores a built-in agent. With `expectedRevision` it refuses to replace anything but the state
 * the edit was made on. The write itself compares the stored text again, so a save that lands
 * between the read and the write is refused too.
 */
export async function upsertBuiltInAgentSettings(
  db: Kysely<Database>,
  userId: string,
  agentId: BuiltInAgentId,
  profile: AgentProfile,
  expectedRevision?: string
): Promise<StoredAgentProfile> {
  const now = Date.now();
  const normalized = normalizeAgentProfile(profile);
  const settingsJson = JSON.stringify(normalized);
  const existing = await readAgentSettingsRow(db, userId, agentId);
  assertAgentRevision(
    expectedRevision,
    existing ? agentContentRevision(existing.settingsJson) : UNSAVED_AGENT_REVISION
  );

  const written = existing
    ? await db
        .updateTable('user_agent_settings')
        .set({ settingsJson, updatedAt: now })
        .where('userId', '=', userId)
        .where('agentId', '=', agentId)
        .where('settingsJson', '=', existing.settingsJson)
        .returning('id')
        .executeTakeFirst()
    : await db
        .insertInto('user_agent_settings')
        .values({ id: generateId(), userId, agentId, settingsJson, createdAt: now, updatedAt: now })
        .onConflict((oc) => oc.columns(['userId', 'agentId']).doNothing())
        .returning('id')
        .executeTakeFirst();
  if (!written) throw staleAgentError();

  return { ...normalized, revision: agentContentRevision(settingsJson) };
}

function parseAgentSettingsRow(
  row: Pick<UserAgentSettingsSelect, 'settingsJson'> | undefined
): AgentProfile | undefined {
  const parsed = safeJsonParse(row?.settingsJson);
  if (!parsed) return undefined;
  if (!isStoredAgentProfile(parsed)) return undefined;

  try {
    return normalizeAgentProfile(parsed);
  } catch {
    return undefined;
  }
}

function isStoredAgentProfile(value: unknown): value is AgentProfile {
  if (!Value.Check(AgentProfileSchema, value)) return false;
  return isAgentId(value.id);
}
