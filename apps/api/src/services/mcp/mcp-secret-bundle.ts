/**
 * Secret persistence for MCP servers: the auth headers of an HTTP server and
 * the secret environment of a stdio one. Each is stored as one JSON map per
 * server in the OS secret store, so values never touch a database row;
 * responses may expose the names only.
 */

import type { SecretDescriptor, SecretStore } from '../secret-store/store';
import { bunSecretStore } from '../secret-store/store';
import { parseJsonStringRecord } from './runtime-config';

export interface McpSecretBundle {
  /** Replaces the stored bundle; an empty map removes it entirely. */
  persist(serverId: string, values: Record<string, string>, store?: SecretStore): Promise<void>;
  /**
   * Reads the bundle; missing or malformed bundles resolve to `{}`.
   * An unavailable secret store also reads as empty: writes fail loudly at
   * configure time, so nothing can be stored that this would silently drop —
   * and servers without secrets must stay reachable without OS secrets.
   */
  read(serverId: string, store?: SecretStore): Promise<Record<string, string>>;
  remove(serverId: string, store?: SecretStore): Promise<void>;
  /** Where the bundle of a server is kept. */
  descriptor(serverId: string): SecretDescriptor;
  /** Sorted names for API responses; values stay in the store. */
  listNames(serverId: string, store?: SecretStore): Promise<string[]>;
}

/** Bundles are stored under `<keyPrefix>:<serverId>`; changing a prefix loses them. */
function createMcpSecretBundle(keyPrefix: string): McpSecretBundle {
  const descriptor = (serverId: string): SecretDescriptor => ({
    service: 'mangostudio',
    name: `${keyPrefix}:${serverId}`,
  });

  const bundle: McpSecretBundle = {
    descriptor,

    async persist(serverId, values, store = bunSecretStore) {
      if (Object.keys(values).length === 0) {
        await bundle.remove(serverId, store);
        return;
      }
      await store.setSecret(descriptor(serverId), JSON.stringify(values));
    },

    async read(serverId, store = bunSecretStore) {
      if (!(await store.isAvailable())) return {};
      const raw = await store.getSecret(descriptor(serverId));
      return raw ? parseJsonStringRecord(raw) : {};
    },

    async remove(serverId, store = bunSecretStore) {
      try {
        await store.deleteSecret(descriptor(serverId));
      } catch {
        // Already gone or store unavailable — nothing left to protect either way.
      }
    },

    async listNames(serverId, store = bunSecretStore) {
      return Object.keys(await bundle.read(serverId, store)).sort();
    },
  };
  return bundle;
}

/** Auth headers of HTTP MCP servers. */
export const mcpHeaderSecrets = createMcpSecretBundle('mcp-headers');
/** Secret environment variables of stdio MCP servers. */
export const mcpEnvSecrets = createMcpSecretBundle('mcp-env');
