/**
 * Secret persistence for MCP servers: the auth headers of an HTTP server and
 * the secret environment of a stdio one. Each is stored as one JSON map per
 * server in the OS secret store, so values never touch a database row;
 * responses may expose the names only.
 *
 * A server has two entries, and its row names the one in use (`secretSlot`). An
 * edit writes the new values to the other entry and then the row, so the address
 * and its credential change in one write: a refused save or a crash in between
 * leaves the old pair, never the old credential with the new address.
 */

import type { McpSecretSlot, McpServerSelect } from '../../db/types';
import type { SecretDescriptor, SecretStore } from '../secret-store/store';
import { bunSecretStore } from '../secret-store/store';
import { parseJsonStringRecord } from './runtime-config';

/** The server a bundle belongs to and the entry its row names. */
export type McpSecretOwner = Pick<McpServerSelect, 'id' | 'secretSlot'>;

export interface McpSecretBundle {
  /** Replaces the values in the entry `owner` names; an empty map removes that entry. */
  persist(
    owner: McpSecretOwner,
    values: Record<string, string>,
    store?: SecretStore
  ): Promise<void>;
  /**
   * Reads the bundle; missing or malformed bundles resolve to `{}`.
   * An unavailable secret store also reads as empty: writes fail loudly at
   * configure time, so nothing can be stored that this would silently drop —
   * and servers without secrets must stay reachable without OS secrets.
   */
  read(owner: McpSecretOwner, store?: SecretStore): Promise<Record<string, string>>;
  /** Removes both entries of a server, or all but the one `keep` names. */
  remove(serverId: string, keep?: McpSecretSlot, store?: SecretStore): Promise<void>;
  /** Every place where a value of this server can be. */
  descriptors(serverId: string): SecretDescriptor[];
  /** Sorted names for API responses; values stay in the store. */
  listNames(owner: McpSecretOwner, store?: SecretStore): Promise<string[]>;
}

const STORED_SLOTS = ['primary', 'spare'] as const satisfies readonly McpSecretSlot[];

/** The entry to write new values to while `slot` is still in use. */
export function unusedSecretSlot(slot: McpSecretSlot): McpSecretSlot {
  return slot === 'primary' ? 'spare' : 'primary';
}

/** Bundles are stored under `<keyPrefix>:<serverId>`; changing a prefix loses them. */
function createMcpSecretBundle(keyPrefix: string): McpSecretBundle {
  const descriptor = (serverId: string, slot: (typeof STORED_SLOTS)[number]): SecretDescriptor => ({
    service: 'mangostudio',
    name: slot === 'primary' ? `${keyPrefix}:${serverId}` : `${keyPrefix}:${serverId}:${slot}`,
  });

  const removeEntry = async (entry: SecretDescriptor, store: SecretStore): Promise<void> => {
    try {
      await store.deleteSecret(entry);
    } catch {
      // Already gone or store unavailable — nothing left to protect either way.
    }
  };

  const bundle: McpSecretBundle = {
    descriptors: (serverId) => STORED_SLOTS.map((slot) => descriptor(serverId, slot)),

    async persist({ id, secretSlot }, values, store = bunSecretStore) {
      const isEmpty = Object.keys(values).length === 0;
      if (secretSlot === 'none') {
        if (isEmpty) return;
        throw new Error(`MCP server "${id}" names no keychain entry to store its secrets in.`);
      }
      const entry = descriptor(id, secretSlot);
      if (isEmpty) await removeEntry(entry, store);
      else await store.setSecret(entry, JSON.stringify(values));
    },

    async read({ id, secretSlot }, store = bunSecretStore) {
      if (secretSlot === 'none' || !(await store.isAvailable())) return {};
      const raw = await store.getSecret(descriptor(id, secretSlot));
      return raw ? parseJsonStringRecord(raw) : {};
    },

    async remove(serverId, keep, store = bunSecretStore) {
      // One after the other: the file store rewrites one file for every removal.
      for (const slot of STORED_SLOTS) {
        if (slot !== keep) await removeEntry(descriptor(serverId, slot), store);
      }
    },

    async listNames(owner, store = bunSecretStore) {
      return Object.keys(await bundle.read(owner, store)).sort();
    },
  };
  return bundle;
}

/** Auth headers of HTTP MCP servers. */
export const mcpHeaderSecrets = createMcpSecretBundle('mcp-headers');
/** Secret environment variables of stdio MCP servers. */
export const mcpEnvSecrets = createMcpSecretBundle('mcp-env');

/** Removes the header and environment entries of a server, or all but the one in use. */
export async function removeMcpSecrets(
  serverId: string,
  inUse?: { readonly transport: McpServerSelect['transport']; readonly secretSlot: McpSecretSlot },
  store?: SecretStore
): Promise<void> {
  const keepFor = (transport: McpServerSelect['transport']) =>
    inUse?.transport === transport ? inUse.secretSlot : undefined;
  await mcpHeaderSecrets.remove(serverId, keepFor('http'), store);
  await mcpEnvSecrets.remove(serverId, keepFor('stdio'), store);
}
