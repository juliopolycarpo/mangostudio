/**
 * Generic provider secret service factory.
 * Extracts the shared resolution/sync logic from the Gemini-specific implementation
 * so other providers can reuse it with minimal configuration.
 */

import { existsSync } from 'node:fs';

import type { ProviderType, SecretMetadataRow } from '@mangostudio/shared/types';

import { getConfig } from '../../../lib/config';
import { createKeyedLock } from '../../../lib/keyed-lock';
import { readTomlStringSections } from '../../../lib/toml';
import { parseStringArray } from '../../../utils/json';
import { maskSecret } from '../../../utils/secrets';
import {
  deleteSecretMetadata,
  listConfigFileSecretNames,
  listSecretMetadata,
  type SecretMetadataInput,
  upsertSecretMetadata,
} from '../../secret-store/metadata';
import { bunSecretStore, type SecretStore } from '../../secret-store/store';

const DEFAULT_SYNC_TTL_MS = 30_000;

let syncTtlMsOverride: number | null = null;

/**
 * Each sync reads the rows and then inserts the missing ones, so overlapping
 * runs would both insert. The lock is per provider rather than per user because
 * synced rows are shared by all users.
 */
const configFileWork = createKeyedLock();

/**
 * Runs `work` with no config-file sync of `provider` under way. Adding a key
 * writes `config.toml` and then its owner's row; a sync in between would take
 * the key for one edited in by hand and insert a shared row.
 *
 * @example await runExclusiveConfigFileWork('openai', () => storeKeyAndRow());
 */
export function runExclusiveConfigFileWork<T>(
  provider: ProviderType,
  work: () => Promise<T>
): Promise<T> {
  return configFileWork.runExclusive(provider, work);
}

/** Not per provider: `openai` and `openai-compatible` keys share variable names. */
const environmentKeyWork = createKeyedLock();

/** Runs `work` while no other connector key is being added to the `.env` file. */
export function runExclusiveEnvironmentKeyWork<T>(work: () => Promise<T>): Promise<T> {
  return environmentKeyWork.runExclusive('.env', work);
}

/**
 * The variable an `environment` connector keeps its key in. Different names can
 * give the same variable: case is ignored and every symbol becomes `_`.
 */
// Usage: environmentKeyVariable('OPENAI_API_KEY', 'my key') // 'OPENAI_API_KEY_MY_KEY'
export function environmentKeyVariable(envVarPrefix: string, connectorName: string): string {
  return `${envVarPrefix}_${connectorName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/**
 * The `config.toml` table that names the keys the hub stored for one user, each
 * with the id of its connector. A key in it is never shared, even when its row is
 * gone (deleted account, restored database, crash before the row was saved).
 */
// Usage: privateKeysSection('openai_api_keys') // 'openai_api_keys_private'
export function privateKeysSection(tomlSection: string): string {
  return `${tomlSection}_private`;
}

type ConfigFileConnectorsListener = (provider: ProviderType) => void;
const configFileListeners = new Set<ConfigFileConnectorsListener>();

/**
 * Calls `listener` after a sync found a key added, replaced or removed in
 * `config.toml`. Returns a function that stops it.
 *
 * @example onConfigFileConnectorsChanged((provider) => dropCachesOf(provider));
 */
export function onConfigFileConnectorsChanged(listener: ConfigFileConnectorsListener): () => void {
  configFileListeners.add(listener);
  return () => configFileListeners.delete(listener);
}

/**
 * Sets the config-file sync debounce used by provider secret services.
 * Passing null restores the production debounce.
 */
export function setProviderSecretSyncTtlForTest(ttlMs: number | null): void {
  if (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs < 0)) {
    throw new RangeError('Provider secret sync TTL must be a non-negative finite number or null.');
  }
  syncTtlMsOverride = ttlMs;
}

/** Configuration required to create a provider secret service instance. */
export interface ProviderSecretServiceConfig {
  /** The provider this service manages. */
  provider: ProviderType;
  /** TOML section name that holds named keys, e.g. 'gemini_api_keys'. */
  tomlSection: string;
  /** Environment variable prefix, e.g. 'GEMINI_API_KEY'. */
  envVarPrefix: string;
  /** Optional gate used to decide whether a config-file entry should become connector metadata. */
  shouldSyncConfigEntry?: (entry: {
    name: string;
    apiKey: string;
    existing?: SecretMetadataRow;
  }) => boolean;
}

/** Injectable dependencies (primarily for testing). */
export interface ProviderSecretServiceDeps {
  secretStore?: SecretStore;
  now?: () => number;
  listMetadata?: (provider: string, userId: string) => Promise<SecretMetadataRow[]>;
  listConfigFileNames?: (provider: string) => Promise<string[]>;
  upsertMetadata?: (input: SecretMetadataInput) => Promise<void>;
  deleteMetadata?: (id: string, userId: string) => Promise<void>;
  tomlFilePath?: string;
}

/** Error thrown when no active key can be resolved for a provider. */
export class ProviderApiKeyMissingError extends Error {
  constructor(provider: ProviderType) {
    super(`No ${provider} API key is configured or enabled. Check your Connectors in Settings.`);
    this.name = 'ProviderApiKeyMissingError';
  }
}

/**
 * Recognizes the example values people leave in `config.toml` and `.env`, so a sample is not
 * taken for a key.
 *
 * It is a guess, and real keys can match it (`sk-test-…`), so it is only for values written into a
 * file by hand. A key the hub stored was typed by a user and accepted by the provider: it counts
 * whatever it looks like, or its connector would vanish and leave the key in the file.
 */
export function isPlaceholderConfigSecretValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();

  if (!normalized) return true;

  return (
    [
      'your-secret-key-here',
      'placeholder',
      'changeme',
      'replace-me',
      'replace_with_real_key',
      'replace-with-real-key',
      'example-key',
      'dummy-key',
      'fake-key',
      'mock-key',
    ].some((pattern) => normalized.includes(pattern)) ||
    normalized.startsWith('sk-test-') ||
    normalized.includes('-test-key-') ||
    normalized.includes('-model-update-key') ||
    normalized.includes('-dummy-') ||
    normalized.includes('-fake-') ||
    normalized.includes('-mock-') ||
    normalized.includes('-sample-') ||
    normalized.includes('-demo-') ||
    normalized.includes('...') ||
    normalized.startsWith('<') ||
    normalized.endsWith('>')
  );
}

/**
 * A connector together with the key it resolves to, and the ids of every
 * connector that would send the same request, its own included.
 */
export type UsableConnector = SecretMetadataRow & { apiKey: string; connectorIds: string[] };

/** What work over all of a provider's connectors has to go on. */
export interface UsableConnectors {
  sources: UsableConnector[];
  /** Connectors that may have a key, but the keychain failed to answer for it. */
  unreadConnectorIds: string[];
}

/** Return type for createProviderSecretService. */
export interface ProviderSecretServiceInstance {
  resolveApiKey(userId: string, requestedModel?: string): Promise<string>;
  /**
   * Every configured connector that has a key, for work that covers all of them
   * such as listing models. Connectors that would send the same request (same key,
   * endpoint and account) are returned once, with all their ids. Those whose key
   * could not be read are named apart. Rejects with
   * {@link ProviderApiKeyMissingError} when there is neither.
   */
  listUsableConnectors(userId: string): Promise<UsableConnectors>;
  syncConfigFileConnectors(userId: string): Promise<void>;
  listMeta: (provider: string, userId: string) => Promise<SecretMetadataRow[]>;
  resolveSecretValue: (connector: SecretMetadataRow) => Promise<string | null>;
}

/**
 * Creates a provider-agnostic secret service.
 * Shared logic: config-file sync, env-var resolution, key resolution by model.
 */
export function createProviderSecretService(
  config: ProviderSecretServiceConfig,
  deps: ProviderSecretServiceDeps = {}
): ProviderSecretServiceInstance {
  const secretStore = deps.secretStore ?? bunSecretStore;
  const now = deps.now ?? (() => Date.now());
  const listMeta = deps.listMetadata ?? listSecretMetadata;
  const listConfigFileNames = deps.listConfigFileNames ?? listConfigFileSecretNames;
  const upsertMeta = deps.upsertMetadata ?? upsertSecretMetadata;
  const deleteMeta = deps.deleteMetadata ?? deleteSecretMetadata;

  // Resolve the config path lazily on every use, never at construction time.
  // Capturing getConfig().configFilePath here would freeze whichever config was
  // active when this module was first imported. In tests that import order can
  // precede loadConfigForTest(), which would pin the developer's real
  // ~/.mango/config.toml and leak its connectors into the in-memory test DB.
  const resolveTomlFilePath = (): string => deps.tomlFilePath ?? getConfig().configFilePath;

  // TTL debounce: avoid re-syncing the config file on every request. The TOML
  // config file rarely changes during runtime, so a 30-second debounce is safe
  // and eliminates redundant disk I/O and DB queries on hot paths like
  // /respond/stream.
  //
  const lastSyncByUser = new Map<string, number>();

  /** The keys the hub stored, by name, each with the id of its connector. */
  const privateKeysOf = (sections: ReturnType<typeof readTomlStringSections>) =>
    new Map(Object.entries(sections[privateKeysSection(config.tomlSection)] ?? {}));

  /** Null when the connector has no key; rejects when the keychain cannot say. */
  const readSecretValue = async (connector: SecretMetadataRow): Promise<string | null> => {
    switch (connector.source) {
      case 'bun-secrets':
        return secretStore.getSecret({
          service: 'mangostudio',
          name: `${config.provider}-api-key:${connector.id}`,
        });

      case 'environment': {
        const envVar = environmentKeyVariable(config.envVarPrefix, connector.name);
        // The bare variable is the vendor's own key. For `openai-compatible` that is OpenAI's,
        // and the connector's base URL belongs to somebody else.
        const vendorKey =
          config.provider === 'openai-compatible' ? undefined : process.env[config.envVarPrefix];
        return process.env[envVar] || vendorKey || null;
      }

      case 'config-file': {
        try {
          const tomlFilePath = resolveTomlFilePath();
          if (existsSync(tomlFilePath)) {
            const parsed = readTomlStringSections(tomlFilePath);
            const value = parsed[config.tomlSection]?.[connector.name];
            if (typeof value !== 'string') return null;
            const isStoredByHub = privateKeysOf(parsed).get(connector.name) === connector.id;
            if (!isStoredByHub && isPlaceholderConfigSecretValue(value)) return null;
            return value;
          }
        } catch {
          return null;
        }
        return null;
      }

      default:
        return null;
    }
  };

  const resolveSecretValue = (connector: SecretMetadataRow): Promise<string | null> =>
    readSecretValue(connector).catch(() => null);

  const isRecentlySynced = (userId: string): boolean => {
    const lastSync = lastSyncByUser.get(userId);
    return Boolean(lastSync && now() - lastSync < (syncTtlMsOverride ?? DEFAULT_SYNC_TTL_MS));
  };

  const syncConfigFileConnectors = (userId: string): Promise<void> => {
    if (isRecentlySynced(userId)) return Promise.resolve();
    return runExclusiveConfigFileWork(config.provider, () => runConfigFileSync(userId));
  };

  /** Never rejects: a config file that cannot be read must not fail the caller's request. */
  const runConfigFileSync = async (userId: string): Promise<void> => {
    let changed = false;
    try {
      // The sync ahead in the queue may have been this user's.
      if (isRecentlySynced(userId)) return;
      const tomlFilePath = resolveTomlFilePath();
      if (!existsSync(tomlFilePath)) return;
      const parsed = readTomlStringSections(tomlFilePath);
      const tomlKeys = parsed[config.tomlSection] ?? {};
      const privateKeys = privateKeysOf(parsed);
      const currentMeta = await listMeta(config.provider, userId);
      const configConnectors = currentMeta.filter((m) => m.source === 'config-file');
      // Includes keys other users added in Settings: those stay theirs.
      const knownNames = new Set(await listConfigFileNames(config.provider));
      const syncableEntries = new Map<string, { apiKey: string; existing?: SecretMetadataRow }>();

      for (const [name, key] of Object.entries(tomlKeys)) {
        if (typeof key !== 'string') continue;

        const existing = configConnectors.find((connector) => connector.name === name);
        const privateConnectorId = privateKeys.get(name);
        if (privateConnectorId === undefined && isPlaceholderConfigSecretValue(key)) continue;
        // Also when a row has the name: after a database restore it can be an older one.
        if (privateConnectorId !== undefined && existing?.id !== privateConnectorId) continue;
        const shouldSync = config.shouldSyncConfigEntry?.({ name, apiKey: key, existing }) ?? true;
        if (!shouldSync) continue;

        syncableEntries.set(name, { apiKey: key, existing });

        if (!existing) {
          if (knownNames.has(name)) continue;
          changed = true;
          await upsertMeta({
            id: crypto.randomUUID(),
            name,
            provider: config.provider,
            configured: true,
            source: 'config-file',
            maskedSuffix: maskSecret(key),
            updatedAt: now(),
            enabledModels: [],
            userId: null,
          });
        } else {
          const currentSuffix = maskSecret(key);
          if (existing.maskedSuffix !== currentSuffix) {
            changed = true;
            await upsertMeta({
              ...existing,
              source: 'config-file',
              configured: true,
              maskedSuffix: currentSuffix,
              updatedAt: now(),
              enabledModels: parseStringArray(existing.enabledModels),
              userId: existing.userId,
              baseUrl: existing.baseUrl ?? null,
              organizationId: existing.organizationId ?? null,
              projectId: existing.projectId ?? null,
            });
          }
        }
      }

      for (const connector of configConnectors) {
        if (!syncableEntries.has(connector.name)) {
          changed = true;
          await deleteMeta(connector.id, userId);
        }
      }

      lastSyncByUser.set(userId, now());
    } catch (err) {
      console.warn(`[${config.provider}] Failed to sync config.toml:`, err);
    }
    // Also after a sync that failed halfway: some rows may already differ.
    if (changed) for (const listener of configFileListeners) listener(config.provider);
  };

  return {
    async resolveApiKey(userId: string, requestedModel?: string): Promise<string> {
      await syncConfigFileConnectors(userId);
      const rows = await listMeta(config.provider, userId);

      for (const row of rows) {
        if (!row.configured) continue;
        const enabled = parseStringArray(row.enabledModels);
        if (requestedModel && !enabled.includes(requestedModel)) continue;
        const value = await resolveSecretValue(row);
        if (value) return value;
      }

      throw new ProviderApiKeyMissingError(config.provider);
    },

    async listUsableConnectors(userId: string): Promise<UsableConnectors> {
      await syncConfigFileConnectors(userId);
      const rows = (await listMeta(config.provider, userId)).filter((row) => row.configured);
      const connectors = new Map<string, UsableConnector>();
      const unreadConnectorIds: string[] = [];
      for (const row of rows) {
        let apiKey: string | null;
        try {
          apiKey = await readSecretValue(row);
        } catch (error) {
          console.warn(
            `[${config.provider}] Could not read the key of connector "${row.name}":`,
            error
          );
          unreadConnectorIds.push(row.id);
          continue;
        }
        if (!apiKey) continue;
        const request = JSON.stringify([apiKey, row.baseUrl, row.organizationId, row.projectId]);
        const same = connectors.get(request);
        if (same) same.connectorIds.push(row.id);
        else connectors.set(request, { ...row, apiKey, connectorIds: [row.id] });
      }
      if (connectors.size === 0 && unreadConnectorIds.length === 0) {
        throw new ProviderApiKeyMissingError(config.provider);
      }
      return { sources: [...connectors.values()], unreadConnectorIds };
    },

    syncConfigFileConnectors,

    listMeta,
    resolveSecretValue,
  };
}
