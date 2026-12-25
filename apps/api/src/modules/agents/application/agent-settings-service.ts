import type {
  AgentMarkdownPreviewResponse,
  AgentProfile,
  AgentProfileListResponse,
  AgentProfileUpsertBody,
  BuiltInAgentId,
  CreateAgentProfileBody,
  DeleteAgentProfileResponse,
  StoredAgentProfile,
} from '@mangostudio/shared/agents';
import { BUILT_IN_DEFAULT_AGENT, BUILT_IN_EXPLORE_AGENT } from '@mangostudio/shared/agents';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { publishSettingsInvalidation } from '../../../services/realtime/settings-invalidation';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import { listToolSettingsDescriptors } from '../../tool-settings/application/tool-settings-service';
import {
  AgentSettingsError,
  assertAgentId,
  isBuiltInAgentId,
  isUserAgentId,
  profileFromBody,
  slugFromName,
  userAgentIdFromSlug,
} from '../domain/agent-profile';
import {
  getSavedBuiltInAgentSettings,
  listSavedBuiltInAgentSettings,
  type SavedBuiltInAgent,
  UNSAVED_AGENT_REVISION,
  upsertBuiltInAgentSettings,
} from '../infrastructure/agent-settings-repository';
import {
  createMarkdownAgent,
  deleteMarkdownAgent,
  listMarkdownAgentProfiles,
  previewAgentMarkdown,
  readStoredMarkdownAgent,
  writeMarkdownAgent,
} from './agent-file-service';

export async function listAgentProfiles(
  db: Kysely<Database>,
  userId: string
): Promise<AgentProfileListResponse> {
  const builtIns = await getEffectiveBuiltInProfiles(db, userId);
  return { agents: [...builtIns, ...listMarkdownAgentProfiles()] };
}

/**
 * The agent as a turn runs it. A Default agent without a prompt of its own uses
 * the "Default text system prompt" setting, read here on every turn so a change
 * to the setting reaches the next one.
 *
 * // Usage: const profile = await getAgentProfile(db, userId, 'default');
 */
export async function getAgentProfile(
  db: Kysely<Database>,
  userId: string,
  rawAgentId: string
): Promise<AgentProfile> {
  const { revision: _revision, ...profile } = await getEditableAgentProfile(db, userId, rawAgentId);
  if (profile.id !== 'default' || profile.systemPrompt.trim()) return profile;

  const { promptSettings } = await getAppSettings(db, userId);
  return { ...profile, systemPrompt: promptSettings.textSystemPrompt };
}

/**
 * The agent as the settings pages show and save it. The Default agent's prompt
 * is only its own: filling in the setting here would make the next save store a
 * copy that no longer follows it.
 *
 * // Usage: return getEditableAgentProfile(db, userId, params.agentId);
 */
export async function getEditableAgentProfile(
  db: Kysely<Database>,
  userId: string,
  rawAgentId: string
): Promise<StoredAgentProfile> {
  const agentId = assertAgentId(rawAgentId);

  if (isBuiltInAgentId(agentId)) {
    return getEffectiveBuiltInProfile(db, userId, agentId);
  }

  return readStoredMarkdownAgent(agentId);
}

/** The preconditions and origin of a write, from its request headers. */
export interface AgentWriteOrigin {
  /** The revision the edit was made on. Without it the write replaces whatever is stored. */
  readonly expectedRevision?: string;
  /** The tab that writes, so it can skip the echo of its own change. */
  readonly writerId?: string;
}

/**
 * Replaces an agent and tells the user's other tabs.
 * @example await updateAgentProfile(db, user.id, 'default', body, { expectedRevision: '"r1"' });
 */
export async function updateAgentProfile(
  db: Kysely<Database>,
  userId: string,
  rawAgentId: string,
  body: AgentProfileUpsertBody,
  { expectedRevision, writerId }: AgentWriteOrigin = {}
): Promise<StoredAgentProfile> {
  const agentId = assertAgentId(rawAgentId);

  if (isBuiltInAgentId(agentId)) {
    const profile = profileFromBody(agentId, body, { type: 'builtin' });
    const stored = await upsertBuiltInAgentSettings(db, userId, agentId, profile, expectedRevision);
    publishSettingsInvalidation(userId, 'agent', writerId);
    return stored;
  }

  const profile = profileFromBody(agentId, body, { type: 'markdown' });
  const stored = writeMarkdownAgent(profile, expectedRevision);
  publishSettingsInvalidation(userId, 'agent', writerId);
  return stored;
}

export function createAgentProfile(
  userId: string,
  body: CreateAgentProfileBody,
  writerId?: string
): StoredAgentProfile {
  const slug = body.slug ? body.slug : slugFromName(body.name);
  if (!slug) {
    throw new AgentSettingsError('Agent name must produce a non-empty slug.', 422, 'VALIDATION');
  }

  const agentId = userAgentIdFromSlug(slug);
  const profile = profileFromBody(agentId, body, { type: 'markdown' });
  const stored = createMarkdownAgent(profile);
  publishSettingsInvalidation(userId, 'agent', writerId);
  return stored;
}

export function deleteAgentProfile(
  userId: string,
  rawAgentId: string,
  writerId?: string
): DeleteAgentProfileResponse {
  const agentId = assertAgentId(rawAgentId);
  if (isBuiltInAgentId(agentId)) {
    throw new AgentSettingsError('Built-in agents cannot be deleted.', 422, 'VALIDATION');
  }

  deleteMarkdownAgent(agentId);
  publishSettingsInvalidation(userId, 'agent', writerId);
  return { success: true };
}

export function previewAgentProfileMarkdown(
  markdown: string,
  agentId: string | undefined = 'user:preview'
): AgentMarkdownPreviewResponse {
  if (!isUserAgentId(agentId)) {
    throw new AgentSettingsError('Preview agent id must be user:<slug>.', 422, 'VALIDATION');
  }

  const preview = previewAgentMarkdown(markdown, agentId);
  return { profile: preview.profile, markdown: preview.markdown };
}

async function getEffectiveBuiltInProfiles(
  db: Kysely<Database>,
  userId: string
): Promise<ReadonlyArray<StoredAgentProfile>> {
  const [savedProfiles, defaultProfile, exploreProfile] = await Promise.all([
    listSavedBuiltInAgentSettings(db, userId),
    synthesizeBuiltInProfile(db, userId, 'default'),
    synthesizeBuiltInProfile(db, userId, 'explore'),
  ]);

  return [
    toStoredBuiltIn(savedProfiles.get('default'), defaultProfile),
    toStoredBuiltIn(savedProfiles.get('explore'), exploreProfile),
  ];
}

async function getEffectiveBuiltInProfile(
  db: Kysely<Database>,
  userId: string,
  agentId: BuiltInAgentId
): Promise<StoredAgentProfile> {
  const saved = await getSavedBuiltInAgentSettings(db, userId, agentId);
  return toStoredBuiltIn(
    saved,
    saved?.profile ?? (await synthesizeBuiltInProfile(db, userId, agentId))
  );
}

/** A row that no longer parses shows the synthesized agent, but a save still has to name it. */
function toStoredBuiltIn(
  saved: SavedBuiltInAgent | undefined,
  synthesized: AgentProfile
): StoredAgentProfile {
  return {
    ...(saved?.profile ?? synthesized),
    revision: saved?.revision ?? UNSAVED_AGENT_REVISION,
  };
}

/**
 * A built-in agent nobody saved. It carries no thinking, effort or iteration
 * value: a value here would outrank the request and the provider's setting.
 */
async function synthesizeBuiltInProfile(
  db: Kysely<Database>,
  userId: string,
  agentId: BuiltInAgentId
): Promise<AgentProfile> {
  const toolSettings = await listToolSettingsDescriptors(db, userId);
  const baseProfile = getBuiltInBaseProfile(agentId);
  const toolNames = toolSettings.tools.filter((tool) => tool.enabled).map((tool) => tool.name);

  return {
    ...baseProfile,
    toolNames,
    toolsEnabled: toolNames.length > 0,
  };
}

function getBuiltInBaseProfile(agentId: BuiltInAgentId): AgentProfile {
  if (agentId === 'explore') return BUILT_IN_EXPLORE_AGENT;
  return BUILT_IN_DEFAULT_AGENT;
}
