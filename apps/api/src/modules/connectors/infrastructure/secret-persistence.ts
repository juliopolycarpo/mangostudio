/**
 * Secret persistence — read and write API keys across all supported storage backends.
 */

import { parseRuntimeEnvFile } from '@mangostudio/shared/runtime-env';
import type { ProviderType, SecretSource } from '@mangostudio/shared/types';

import { getConfig, getConfigEnvFilePath, reloadSecretEnv } from '../../../lib/config';
import { readUtf8FileOrNull, SECRET_FILE_MODE, writeFileAtomic } from '../../../lib/safe-file';
import {
  deleteTomlSectionValue,
  readTomlDocument,
  readTomlStringSections,
  setTomlSectionValue,
  stringifyTomlDocument,
} from '../../../lib/toml';
import {
  environmentKeyVariable,
  isPlaceholderConfigSecretValue,
} from '../../../services/providers/core/secret-service';
import {
  listConfigFileSecretNames,
  listEnvironmentSecrets,
} from '../../../services/secret-store/metadata';
import { bunSecretStore } from '../../../services/secret-store/store';
import { maskSecret } from '../../../utils/secrets';
import { PROVIDER_SECRET_CONFIG } from '../domain/connector';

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
      await bunSecretStore.setSecret(
        { service: 'mangostudio', name: `${provider}-api-key:${id}` },
        apiKey
      );
      break;

    case 'config-file': {
      const configPath = getConfig().configFilePath;
      const config = readTomlDocument(configPath);
      setTomlSectionValue(config, cfg.tomlSection, name, apiKey);
      writeFileAtomic(configPath, stringifyTomlDocument(config), { mode: SECRET_FILE_MODE });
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

/**
 * Whether a provider's config-file key name is in use: by a connector of any
 * user, or by a key written into the file by hand. A placeholder is not a key.
 */
// Usage: if (await isConfigFileKeyNameTaken('openai', 'work')) refuse();
export async function isConfigFileKeyNameTaken(
  provider: ProviderType,
  name: string
): Promise<boolean> {
  if ((await listConfigFileSecretNames(provider)).includes(name)) return true;
  const sections = readTomlStringSections(getConfig().configFilePath);
  const keys = new Map(
    Object.entries(sections[PROVIDER_SECRET_CONFIG[provider].tomlSection] ?? {})
  );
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

/** Removes an API key from the storage backend. */
export async function removeSecret(
  id: string,
  name: string,
  provider: ProviderType,
  source: SecretSource
): Promise<void> {
  const cfg = PROVIDER_SECRET_CONFIG[provider];

  switch (source) {
    case 'bun-secrets':
      try {
        await bunSecretStore.deleteSecret({
          service: 'mangostudio',
          name: `${provider}-api-key:${id}`,
        });
      } catch {
        // Ignore — secret may already be gone
      }
      break;

    case 'config-file': {
      try {
        const configPath = getConfig().configFilePath;
        const config = readTomlDocument(configPath);
        if (deleteTomlSectionValue(config, cfg.tomlSection, name)) {
          writeFileAtomic(configPath, stringifyTomlDocument(config), { mode: SECRET_FILE_MODE });
        }
      } catch (err) {
        console.error(`[connectors] Failed to remove key from config.toml:`, err);
      }
      break;
    }

    case 'environment': {
      try {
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
      } catch (err) {
        console.error(`[connectors] Failed to remove key from .env:`, err);
      }
      break;
    }
  }
}
