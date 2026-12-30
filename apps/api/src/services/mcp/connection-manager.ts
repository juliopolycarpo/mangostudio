/**
 * Lazy per-user MCP connection registry: one client per (userId, serverId),
 * single-flight connects, last-known status tracking, and idle keep-alive
 * (sessions are held until the server row changes or the app shuts down).
 * There is no background retry loop — a failed or dropped session simply
 * reconnects on next use, which is also how a runtime restart heals: the
 * session it was holding is gone, and the next caller opens a fresh one.
 *
 * A read that finds its session lost is repeated once on a fresh one
 * ({@link readFromMcpServer}). A tool call is not: it may have run, and the
 * server's state it relied on is gone, so its caller gets the failure.
 *
 * A server row belongs to exactly one environment, so `(userId, serverId)`
 * stays unique without the environment in the key.
 */

import type { McpServerStatus, McpToolDescriptor } from '@mangostudio/shared/mcp';

import { publishSettingsInvalidation } from '../realtime/settings-invalidation';
import { classifyMcpCallFailure } from './call-failure';
import { connectMcpClient } from './runtime-session';
import type { McpClientHandle, McpRequestOptions, McpServerRuntimeConfig } from './types';

export interface McpRuntimeStatus {
  status: McpServerStatus;
  /** Failure detail when `status` is `error`. */
  error?: string;
}

interface ManagedConnection {
  readonly userId: string;
  /** Whose runtime holds the session. */
  readonly environmentId: string;
  handle: McpClientHandle | null;
  connectPromise: Promise<McpClientHandle> | null;
  status: McpServerStatus;
  error?: string;
  /** listTools cache for the live session; null until first listing. */
  tools: McpToolDescriptor[] | null;
  /** Goes up with every `tools/list_changed`, so a listing already under way is not cached. */
  toolsRevision: number;
}

const connections = new Map<string, ManagedConnection>();

type McpClientConnector = typeof connectMcpClient;
let connectorOverride: McpClientConnector | null = null;

/** Swaps the client factory for tests; pass null to restore the real one. */
export function setMcpClientConnectorForTest(connector: McpClientConnector | null): void {
  connectorOverride = connector;
}

function connectionKey(userId: string, serverId: string): string {
  return `${userId}:${serverId}`;
}

/**
 * Moves a connection to a new status and tells the user's open settings pages, which
 * then read the list again. A connection that was replaced or disposed says nothing:
 * its server has another status by now.
 */
function setStatus(key: string, entry: ManagedConnection, status: McpServerStatus): void {
  entry.status = status;
  if (connections.get(key) === entry) publishSettingsInvalidation(entry.userId, 'mcp');
}

/** Last-known status without forcing a connect (listing stays passive). */
export function getMcpRuntimeStatus(userId: string, serverId: string): McpRuntimeStatus {
  const entry = connections.get(connectionKey(userId, serverId));
  if (!entry) return { status: 'disconnected' };
  return { status: entry.status, error: entry.error };
}

/**
 * Returns the live client for a server, connecting on first use. Concurrent
 * callers during a connect share the same in-flight promise.
 * // Usage: const handle = await getMcpClient(userId, config)
 */
export function getMcpClient(
  userId: string,
  config: McpServerRuntimeConfig
): Promise<McpClientHandle> {
  const key = connectionKey(userId, config.id);
  const existing = connections.get(key);
  if (existing?.handle) return Promise.resolve(existing.handle);
  if (existing?.connectPromise) return existing.connectPromise;

  const entry: ManagedConnection = {
    userId,
    environmentId: config.environmentId,
    handle: null,
    connectPromise: null,
    status: 'connecting',
    tools: null,
    toolsRevision: 0,
  };
  connections.set(key, entry);
  setStatus(key, entry, 'connecting');

  const connect = connectorOverride ?? connectMcpClient;
  entry.connectPromise = connect(config, {
    userId,
    onSessionClosed: () => {
      // The server dropped the session (crash, socket close): forget the dead
      // handle but keep the entry so status reads `disconnected` until reuse.
      entry.handle = null;
      entry.tools = null;
      setStatus(key, entry, 'disconnected');
    },
    onToolListChanged: () => {
      entry.toolsRevision += 1;
      entry.tools = null;
    },
  }).then(
    (handle) => {
      entry.handle = handle;
      entry.connectPromise = null;
      entry.error = undefined;
      setStatus(key, entry, 'connected');
      return handle;
    },
    (error: unknown) => {
      entry.connectPromise = null;
      entry.error = error instanceof Error ? error.message : String(error);
      setStatus(key, entry, 'error');
      throw error;
    }
  );
  return entry.connectPromise;
}

/**
 * Runs a request without side effects, repeating it once when an already open
 * session turns out to be lost. Never pass a tool call.
 * // Usage: await readFromMcpServer(userId, config, (handle) => handle.listTools())
 */
export async function readFromMcpServer<T>(
  userId: string,
  config: McpServerRuntimeConfig,
  read: (handle: McpClientHandle) => Promise<T>
): Promise<T> {
  const key = connectionKey(userId, config.id);
  const reused = connections.get(key)?.handle;
  const handle = await getMcpClient(userId, config);
  try {
    return await read(handle);
  } catch (error) {
    // A server that loses a session it has just opened would lose the next one too.
    const lost = connections.get(key)?.handle !== handle;
    if (handle !== reused || !lost || classifyMcpCallFailure(error) !== 'server_closed') {
      throw error;
    }
  }
  return await read(await getMcpClient(userId, config));
}

/**
 * Lists a server's tools through the per-session cache, connecting on first
 * use. The cache lives on the managed connection, so reconnects and
 * `notifications/tools/list_changed` both invalidate it.
 * // Usage: const tools = await listMcpToolsCached(userId, config)
 */
export async function listMcpToolsCached(
  userId: string,
  config: McpServerRuntimeConfig,
  options?: McpRequestOptions
): Promise<McpToolDescriptor[]> {
  const key = connectionKey(userId, config.id);
  const cached = connections.get(key);
  if (cached?.handle && cached.tools) return cached.tools;

  return await readFromMcpServer(userId, config, async (handle) => {
    const entry = connections.get(key);
    const revisionBefore = entry?.toolsRevision;
    const tools = await handle.listTools(options);
    if (entry?.handle === handle && entry.toolsRevision === revisionBefore) entry.tools = tools;
    return tools;
  });
}

/**
 * Closes and forgets a server's connection — called when its row is updated,
 * disabled, or deleted so the next use reconnects with fresh config.
 */
export async function disposeMcpServer(userId: string, serverId: string): Promise<void> {
  const key = connectionKey(userId, serverId);
  const entry = connections.get(key);
  if (!entry) return;
  connections.delete(key);

  if (entry.handle) {
    await closeQuietly(entry.handle);
  } else if (entry.connectPromise) {
    // A connect is in flight; close its client once it lands so the stale
    // config's session never lingers. A rejected connect needs no cleanup.
    entry.connectPromise
      .then((handle) => closeStaleSession(key, entry.environmentId, handle))
      .catch(() => undefined);
  }
}

/**
 * Closes the session of a server that failed a check, or stops its connect, and keeps
 * the failure as its status, so the settings page and the check say the same.
 *
 * @example await failMcpServer(userId, serverId, 'MCP server did not respond within 10s.');
 */
export async function failMcpServer(
  userId: string,
  serverId: string,
  message: string
): Promise<void> {
  const key = connectionKey(userId, serverId);
  const failed = connections.get(key);
  if (!failed) return;
  const closed = disposeMcpServer(userId, serverId);
  const entry: ManagedConnection = {
    userId,
    environmentId: failed.environmentId,
    handle: null,
    connectPromise: null,
    status: 'error',
    error: message,
    tools: null,
    toolsRevision: 0,
  };
  connections.set(key, entry);
  setStatus(key, entry, 'error');
  await closed;
}

/**
 * Closes the session of a connect that landed after its server was disposed. A
 * runtime holds one session per server id and closes it by that id, so once a
 * newer connect to the same runtime has replaced it there is nothing to close.
 */
async function closeStaleSession(
  key: string,
  environmentId: string,
  handle: McpClientHandle
): Promise<void> {
  const newer = connections.get(key);
  if (newer?.environmentId !== environmentId) return await closeQuietly(handle);
  // A newer connect still in flight decides it: if it fails, the old session may remain.
  await newer.connectPromise?.catch(() => undefined);
  if (newer.handle) return await closeQuietly(handle, { sessionReplaced: true });
  // The failed one may have been retried already.
  if (connections.get(key) !== newer) return await closeStaleSession(key, environmentId, handle);
  await closeQuietly(handle);
}

/** Closes every held connection; wired into server shutdown. */
export async function closeAllMcpClients(): Promise<void> {
  const entries = [...connections.values()];
  connections.clear();
  await Promise.all(entries.map((entry) => (entry.handle ? closeQuietly(entry.handle) : null)));
}

async function closeQuietly(
  handle: McpClientHandle,
  options?: { readonly sessionReplaced: boolean }
): Promise<void> {
  try {
    await handle.close(options);
  } catch {
    // Session already torn down — closing is best-effort.
  }
}
