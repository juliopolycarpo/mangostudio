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

import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';

import type { McpSecretSlot, McpServerSelect } from '../../db/types';
import { type RemovableSecret, removeStoredSecrets } from '../secret-store/remove-stored-secrets';
import type { SecretDescriptor, SecretStore } from '../secret-store/store';
import { bunSecretStore } from '../secret-store/store';
import { parseJsonStringRecord } from './runtime-config';

/** The server a bundle belongs to and the entry its row names. */
export type McpSecretOwner = Pick<McpServerSelect, 'id' | 'secretSlot'>;

export interface McpSecretBundle {
  /** Replaces the values in the entry `owner` names. */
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
  /** Every place where a value of this server can be, with the entry each one is. */
  descriptors(serverId: string): Array<SecretDescriptor & { readonly slot: McpSecretSlot }>;
  /** Sorted names for API responses; values stay in the store. */
  listNames(owner: McpSecretOwner, store?: SecretStore): Promise<string[]>;
}

const STORED_SLOTS = ['primary', 'spare'] as const satisfies readonly McpSecretSlot[];

/** The entry to write new values to while `slot` is still in use. */
export function unusedSecretSlot(slot: McpSecretSlot): McpSecretSlot {
  return slot === 'primary' ? 'spare' : 'primary';
}

/** The entry of a server that is being added. */
export function initialSecretSlot(values: Readonly<Record<string, string>>): McpSecretSlot {
  return Object.keys(values).length > 0 ? 'primary' : 'none';
}

/** Bundles are stored under `<keyPrefix>:<serverId>`; changing a prefix loses them. */
function createMcpSecretBundle(keyPrefix: string): McpSecretBundle {
  const descriptor = (serverId: string, slot: (typeof STORED_SLOTS)[number]): SecretDescriptor => ({
    service: 'mangostudio',
    name: slot === 'primary' ? `${keyPrefix}:${serverId}` : `${keyPrefix}:${serverId}:${slot}`,
  });

  const bundle: McpSecretBundle = {
    descriptors: (serverId) =>
      STORED_SLOTS.map((slot) => ({ ...descriptor(serverId, slot), slot })),

    async persist({ id, secretSlot }, values, store = bunSecretStore) {
      if (secretSlot === 'none') {
        throw new Error(`MCP server "${id}" names no keychain entry to store its secrets in.`);
      }
      await store.setSecret(descriptor(id, secretSlot), JSON.stringify(values));
    },

    async read({ id, secretSlot }, store = bunSecretStore) {
      if (secretSlot === 'none' || !(await store.isAvailable())) return {};
      const raw = await store.getSecret(descriptor(id, secretSlot));
      return raw ? parseJsonStringRecord(raw) : {};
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

/**
 * What a row that names a slot says about it. Migration 078 gave `primary` to every server it
 * found, with a credential or without, and nothing else in the row tells the two apart.
 */
const IN_USE_RECORD = {
  none: 'none',
  primary: 'unknown',
  spare: 'stored',
} as const satisfies Record<McpSecretSlot, RemovableSecret['recorded']>;

/**
 * Removes the header and environment entries of a server and names those that may still be
 * there. With `keepInUse` the entry its row names stays, which is the cleanup after an edit.
 */
export function removeMcpSecrets(
  server: McpSecretOwner & Pick<McpServerSelect, 'transport'>,
  options: { readonly keepInUse?: boolean; readonly store?: SecretStore } = {}
): Promise<StoredSecretsLeft | undefined> {
  const entries = [
    ...mcpHeaderSecrets.descriptors(server.id).map((entry) => ({ ...entry, transport: 'http' })),
    ...mcpEnvSecrets.descriptors(server.id).map((entry) => ({ ...entry, transport: 'stdio' })),
  ].flatMap(({ slot, transport, ...descriptor }) => {
    const inUse = transport === server.transport && slot === server.secretSlot;
    if (inUse && options.keepInUse) return [];
    return [{ ...descriptor, recorded: inUse ? IN_USE_RECORD[slot] : ('none' as const) }];
  });
  return removeStoredSecrets(entries, options.store);
}
