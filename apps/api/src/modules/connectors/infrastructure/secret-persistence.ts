/**
 * Secret persistence — read and write API keys across all supported storage backends.
 */

import { isTomlTable } from '@mangostudio/shared/library/machine';
import { parseRuntimeEnvFile } from '@mangostudio/shared/runtime-env';
import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';
import type { ProviderType, SecretSource } from '@mangostudio/shared/types';

import { getConfig, getConfigEnvFilePath, reloadSecretEnv } from '../../../lib/config';
import { readUtf8FileOrNull, SECRET_FILE_MODE, writeFileAtomic } from '../../../lib/safe-file';
import { readTomlDocument, readTomlStringSections } from '../../../lib/toml';
import { editTomlFile, type TomlEdit } from '../../../lib/toml-edit';
import {
  environmentKeyVariable,
  isPlaceholderConfigSecretValue,
  privateKeysSection,
} from '../../../services/providers/core/secret-service';
import {
  hasSecretMetadata,
  listConfigFileSecretNames,
  listEnvironmentSecrets,
  listOwnedConfigFileSecrets,
} from '../../../services/secret-store/metadata';
import { removeStoredSecrets } from '../../../services/secret-store/remove-stored-secrets';
import { bunSecretStore, type SecretDescriptor } from '../../../services/secret-store/store';
import { maskSecret } from '../../../utils/secrets';
import { PROVIDER_SECRET_CONFIG } from '../domain/connector';

/** Where a connector's key is kept when it is in the keychain. */
export function connectorSecretDescriptor(provider: string, id: string): SecretDescriptor {
  return { service: 'mangostudio', name: `${provider}-api-key:${id}` };
}

/** Persists an API key in the storage backend selected by `source`. */
export async function persistSecret(
  id: string,
  name: string,
  provider: ProviderType,
  source: SecretSource,
  apiKey: string
): Promise<void> {
  const cfg = PROVIDER_SECRET_CONFIG[provider];

  switch (source) {
    case 'bun-secrets':
      await bunSecretStore.setSecret(connectorSecretDescriptor(provider, id), apiKey);
      break;

    case 'config-file': {
      const configPath = getConfig().configFilePath;
      const edits = [
        { section: cfg.tomlSection, key: name, value: apiKey },
        // Same write as the key, so no crash can leave the key without it.
        { section: privateKeysSection(cfg.tomlSection), key: name, value: id },
      ];
      writeFileAtomic(configPath, editTomlFile(configPath, edits), { mode: SECRET_FILE_MODE });
      break;
    }

    case 'environment': {
      const envPath = getConfigEnvFilePath(getConfig().configFilePath);
      const envVar = environmentKeyVariable(cfg.envPrefix, name);
      const currentContent = readUtf8FileOrNull(envPath) ?? '';
      writeFileAtomic(envPath, `${currentContent}\n${envVar}="${apiKey}"\n`, {
        mode: SECRET_FILE_MODE,
      });
      // Re-sync process.env from the file so the new key resolves immediately,
      // without forwarding it to detached children (the spawn allowlist withholds it).
      reloadSecretEnv();
      break;
    }
  }
}

function hasSectionKey(config: Record<string, unknown>, section: string, key: string): boolean {
  const table = config[section];
  return isTomlTable(table) && Object.hasOwn(table, key);
}

/** The connector a `config.toml` key was stored for, or undefined for a key added by hand. */
function privateConnectorIdOf(
  config: Record<string, unknown>,
  tomlSection: string,
  name: string
): unknown {
  const section = config[privateKeysSection(tomlSection)];
  return isTomlTable(section) && Object.hasOwn(section, name) ? section[name] : undefined;
}

/**
 * Marks the `config.toml` keys that hubs stored for a user before they wrote the
 * mark with the key. Runs at startup, before any sync. Never rejects: a config
 * file that cannot be written must not stop the hub.
 *
 * @example await markPrivateConfigFileKeys();
 */
export async function markPrivateConfigFileKeys(): Promise<void> {
  try {
    const owned = await listOwnedConfigFileSecrets();
    const configPath = getConfig().configFilePath;
    const config = readTomlDocument(configPath);
    const edits: TomlEdit[] = [];
    for (const { id, name, provider } of owned) {
      const { tomlSection } = PROVIDER_SECRET_CONFIG[provider as ProviderType];
      if (!hasSectionKey(config, tomlSection, name)) continue;
      if (privateConnectorIdOf(config, tomlSection, name) !== undefined) continue;
      edits.push({ section: privateKeysSection(tomlSection), key: name, value: id });
    }
    if (edits.length > 0) {
      writeFileAtomic(configPath, editTomlFile(configPath, edits), { mode: SECRET_FILE_MODE });
    }
  } catch (err) {
    console.error('[connectors] Failed to mark private keys in config.toml:', err);
  }
}

/**
 * Whether a provider's config-file key name is in use: by a connector of any
 * user, or by a key written into the file by hand. A placeholder is not a key.
 *
 * A key the hub stored for a connector that no row has is not in use either: the
 * hub stopped between the key and the row, or the row is gone. No sync gives
 * such a key to anybody, so a new connector may take the name and replace it.
 */
// Usage: if (await isConfigFileKeyNameTaken('openai', 'work')) refuse();
export async function isConfigFileKeyNameTaken(
  provider: ProviderType,
  name: string
): Promise<boolean> {
  if ((await listConfigFileSecretNames(provider)).includes(name)) return true;
  const { tomlSection } = PROVIDER_SECRET_CONFIG[provider];
  const connectorId = privateConnectorIdOf(
    readTomlDocument(getConfig().configFilePath),
    tomlSection,
    name
  );
  if (typeof connectorId === 'string') return hasSecretMetadata(connectorId);
  const sections = readTomlStringSections(getConfig().configFilePath);
  const keys = new Map(Object.entries(sections[tomlSection] ?? {}));
  return !isPlaceholderConfigSecretValue(keys.get(name) ?? '');
}

/** The `.env` connectors, of any user and provider, that keep their key in `envVar`. */
async function listConnectorsStoredIn(envVar: string) {
  return (await listEnvironmentSecrets()).filter(({ provider, name }) => {
    const { envPrefix } = PROVIDER_SECRET_CONFIG[provider as ProviderType];
    return environmentKeyVariable(envPrefix, name) === envVar;
  });
}

function readStoredEnvironmentKey(envVar: string): string {
  const stored = parseRuntimeEnvFile(getConfigEnvFilePath(getConfig().configFilePath));
  return new Map(Object.entries(stored)).get(envVar) ?? '';
}

/**
 * The `.env` variable a connector with this name would share, or null when it is
 * free. One is in use by a connector of any user or provider, or by a key written
 * into the file by hand. A placeholder is not a key.
 */
// Usage: if (await findTakenEnvironmentVariable('openai', 'work')) refuse();
export async function findTakenEnvironmentVariable(
  provider: ProviderType,
  name: string
): Promise<string | null> {
  const envVar = environmentKeyVariable(PROVIDER_SECRET_CONFIG[provider].envPrefix, name);
  const taken =
    (await listConnectorsStoredIn(envVar)).length > 0 ||
    !isPlaceholderConfigSecretValue(readStoredEnvironmentKey(envVar));
  return taken ? envVar : null;
}

/**
 * Whether the key in `envVar` came from another connector. Hubs that ran before
 * names were checked can have several connectors on one variable; the file holds
 * the key added last, recognizable by the suffix its row shows.
 */
async function holdsKeyOfAnotherConnector(id: string, envVar: string): Promise<boolean> {
  const connectors = await listConnectorsStoredIn(envVar);
  if (!connectors.some((connector) => connector.id !== id)) return false;
  const own = connectors.find((connector) => connector.id === id);
  return own?.maskedSuffix !== maskSecret(readStoredEnvironmentKey(envVar));
}

/**
 * Removes an API key from the storage backend. Rejects when `config.toml` or
 * `.env` cannot be changed: the key is then still there, so its connector must
 * stay too. The keychain may be gone for good, so when it refuses the connector can
 * still go, and the answer names the entry that may be left.
 *
 * Call it inside `runExclusiveConfigFileWork` or `runExclusiveEnvironmentKeyWork`.
 */
export async function removeSecret(
  id: string,
  name: string,
  provider: ProviderType,
  source: SecretSource
): Promise<StoredSecretsLeft | undefined> {
  const cfg = PROVIDER_SECRET_CONFIG[provider];

  switch (source) {
    case 'bun-secrets':
      return await removeStoredSecrets([
        { ...connectorSecretDescriptor(provider, id), recorded: 'stored' },
      ]);

    case 'config-file': {
      const configPath = getConfig().configFilePath;
      const config = readTomlDocument(configPath);
      const privateConnectorId = privateConnectorIdOf(config, cfg.tomlSection, name);
      // The key of another connector, which took the name while this row was away.
      if (privateConnectorId !== undefined && privateConnectorId !== id) break;
      const edits = [cfg.tomlSection, privateKeysSection(cfg.tomlSection)]
        .filter((section) => hasSectionKey(config, section, name))
        .map((section) => ({ section, key: name, value: undefined }));
      if (edits.length > 0) {
        writeFileAtomic(configPath, editTomlFile(configPath, edits), { mode: SECRET_FILE_MODE });
      }
      break;
    }

    case 'environment': {
      const envVar = environmentKeyVariable(cfg.envPrefix, name);
      // Before the file is read: nothing may be added between its read and write.
      if (await holdsKeyOfAnotherConnector(id, envVar)) break;
      const envPath = getConfigEnvFilePath(getConfig().configFilePath);
      const content = readUtf8FileOrNull(envPath);
      if (content !== null) {
        const lines = content.split('\n').filter((l) => !l.trim().startsWith(`${envVar}=`));
        writeFileAtomic(envPath, lines.join('\n'), { mode: SECRET_FILE_MODE });
        // Re-sync process.env so the running server stops resolving the removed key.
        reloadSecretEnv();
      }
      break;
    }
  }
}
