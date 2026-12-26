import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import type {
  AddMcpServerBody,
  DeleteMcpServerResponse,
  McpServer,
  McpServerListResponse,
  McpServerToolsResponse,
  McpToolDescriptor,
  TestMcpServerResponse,
  UpdateMcpServerBody,
} from '@mangostudio/shared/mcp';
import { buildMcpToolName } from '@mangostudio/shared/mcp/tool-naming';
import type { Kysely } from 'kysely';

import type { Database, McpServerSelect } from '../../../db/types';
import { findCredentialArguments } from '../../../lib/credential-arguments';
import { createKeyedLock } from '../../../lib/keyed-lock';
import {
  disposeMcpServer,
  failMcpServer,
  getMcpRuntimeStatus,
  readFromMcpServer,
} from '../../../services/mcp/connection-manager';
import {
  initialSecretSlot,
  mcpEnvSecrets,
  mcpHeaderSecrets,
  type McpSecretOwner,
  removeMcpSecrets,
  unusedSecretSlot,
} from '../../../services/mcp/mcp-secret-bundle';
import {
  parseJsonStringArray,
  parseJsonStringRecord,
  toMcpRuntimeConfig,
} from '../../../services/mcp/runtime-config';
import type { McpClientHandle } from '../../../services/mcp/types';
import { withPromiseTimeout } from '../../../services/providers/core/probe-timeout';
import { publishSettingsInvalidation } from '../../../services/realtime/settings-invalidation';
import { generateId } from '../../../utils/id';
import { environmentRepository } from '../../environments/infrastructure/environment-repository';
import { listSavedToolSettings } from '../../tool-settings/infrastructure/tool-settings-repository';
import { assertTransportInvariants, McpServerError } from '../domain/mcp-server';
import {
  deleteMcpServerRow,
  getMcpServerRow,
  insertMcpServerRow,
  listMcpServerRows,
  updateMcpServerRow,
} from '../infrastructure/mcp-server-repository';
import { analyzeMcpHttpUrl } from './mcp-credential-policy';

/** Hard cap on the explicit connection probe (connect + listTools). */
const TEST_MCP_SERVER_TIMEOUT_MS = 10_000;

/** Stands for a value a read-only key does not get. */
const HIDDEN_VALUE = '[hidden]';

/** One change of a server at a time: two edits would write to the same unused keychain entry. */
const serverWriteLock = createKeyedLock();

/**
 * Lists the servers of a user. `hideCredentials` is for a caller that cannot write
 * them: one that can would save what it was shown over the real value.
 *
 * @example await listMcpServers(db, user.id, { hideCredentials: apiKeyScope === 'read-only' });
 */
export async function listMcpServers(
  db: Kysely<Database>,
  userId: string,
  options: { readonly hideCredentials?: boolean } = {}
): Promise<McpServerListResponse> {
  const rows = await listMcpServerRows(db, userId);
  const servers = await Promise.all(rows.map((row) => toPublicServer(userId, row)));
  return { servers: options.hideCredentials ? servers.map(withoutCredentials) : servers };
}

/** Any variable may be a credential, whatever its name, so `env` keeps names only. */
function withoutCredentials(server: McpServer): McpServer {
  // The command goes first, so its position is 1 and the first argument has 2.
  const hidden = new Set(
    findCredentialArguments([server.command ?? '', ...server.args]).map(({ position }) => position)
  );
  return {
    ...server,
    command: hidden.has(1) ? HIDDEN_VALUE : server.command,
    args: server.args.map((arg, index) => (hidden.has(index + 2) ? HIDDEN_VALUE : arg)),
    env: Object.fromEntries(Object.keys(server.env).map((name) => [name, HIDDEN_VALUE])),
    url:
      server.url !== null && URL.canParse(server.url)
        ? analyzeMcpHttpUrl(server.url).normalizedUrl
        : server.url && HIDDEN_VALUE,
  };
}

export async function createMcpServer(
  db: Kysely<Database>,
  userId: string,
  body: AddMcpServerBody,
  writerId?: string
): Promise<McpServer> {
  const stdio = body.transport === 'stdio';
  const command = stdio ? body.command : null;
  const url = stdio ? null : body.url;
  assertTransportInvariants({ transport: body.transport, command, url });
  const environmentId = await requireOwnedEnvironment(userId, body.environmentId);

  const now = Date.now();
  const id = generateId();
  const secrets = (stdio ? body.secretEnv : body.headers) ?? {};
  const secretSlot = initialSecretSlot(secrets);
  const server = { id, transport: body.transport, secretSlot };
  try {
    if (secretSlot !== 'none') await persistMcpSecrets(server, body.transport, secrets);
    await insertMcpServerRow(db, {
      id,
      userId,
      name: body.name,
      slug: body.slug,
      transport: body.transport,
      environmentId,
      command,
      argsJson: JSON.stringify(stdio ? (body.args ?? []) : []),
      envJson: JSON.stringify(stdio ? (body.env ?? {}) : {}),
      url,
      enabled: (body.enabled ?? true) ? 1 : 0,
      timeoutMs: body.timeoutMs ?? null,
      secretSlot,
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    await removeMcpSecrets(server);
    throw error;
  }
  publishSettingsInvalidation(userId, 'mcp', writerId);

  return toPublicServer(userId, await requireMcpServerRow(db, userId, id));
}

/** The revision of a server: every write gives its row a later `updatedAt`. */
function serverRevision(row: Pick<McpServerSelect, 'updatedAt'>): string {
  return `"${row.updatedAt}"`;
}

/**
 * Applies the fields in `body` to a server and tells the user's other tabs. With
 * `expectedRevision` it refuses an edit made on an older state, since a form sends every field.
 *
 * @example await updateMcpServer(db, user.id, id, body, { expectedRevision: server.revision });
 */
export async function updateMcpServer(
  db: Kysely<Database>,
  userId: string,
  id: string,
  body: UpdateMcpServerBody,
  origin: { readonly expectedRevision?: string; readonly writerId?: string } = {}
): Promise<McpServer> {
  await serverWriteLock.runExclusive(id, () => writeMcpServer(db, userId, id, body, origin));
  publishSettingsInvalidation(userId, 'mcp', origin.writerId);
  return toPublicServer(userId, await requireMcpServerRow(db, userId, id));
}

async function writeMcpServer(
  db: Kysely<Database>,
  userId: string,
  id: string,
  body: UpdateMcpServerBody,
  origin: { readonly expectedRevision?: string }
): Promise<void> {
  const row = await requireMcpServerRow(db, userId, id);
  if (origin.expectedRevision !== undefined && origin.expectedRevision !== serverRevision(row)) {
    throw staleMcpServerError();
  }

  const merged = {
    transport: body.transport ?? row.transport,
    command: body.command ?? row.command,
    url: body.url ?? row.url,
  };
  assertTransportInvariants(merged);
  const environmentId =
    body.environmentId === undefined
      ? undefined
      : await requireOwnedEnvironment(userId, body.environmentId);

  // Each transport owns one secret bundle: headers for http, the child environment
  // for stdio. New values go to the entry the row does not name, so until the row is
  // written the old address keeps its old credential, and afterwards has only the new one.
  const secrets = merged.transport === 'http' ? body.headers : body.secretEnv;
  const hasNewSecrets = secrets !== undefined && Object.keys(secrets).length > 0;
  const replacesSecrets = secrets !== undefined || merged.transport !== row.transport;
  const secretSlot = hasNewSecrets
    ? unusedSecretSlot(row.secretSlot)
    : replacesSecrets
      ? 'none'
      : row.secretSlot;
  if (hasNewSecrets) await persistMcpSecrets({ id, secretSlot }, merged.transport, secrets);

  const written = await updateMcpServerRow(db, userId, row, {
    ...(body.name !== undefined && { name: body.name }),
    ...(body.slug !== undefined && { slug: body.slug }),
    ...(body.transport !== undefined && { transport: body.transport }),
    ...(environmentId !== undefined && { environmentId }),
    ...(body.command !== undefined && { command: body.command }),
    ...(body.args !== undefined && { argsJson: JSON.stringify(body.args) }),
    ...(body.env !== undefined && { envJson: JSON.stringify(body.env) }),
    ...(body.url !== undefined && { url: body.url }),
    ...(body.enabled !== undefined && { enabled: body.enabled ? 1 : 0 }),
    ...(body.timeoutMs !== undefined && { timeoutMs: body.timeoutMs }),
    secretSlot,
    updatedAt: Math.max(Date.now(), row.updatedAt + 1),
  }).catch(async (error: unknown) => {
    if (hasNewSecrets) await removeMcpSecrets(row, { keepInUse: true });
    throw error;
  });
  if (!written) {
    if (hasNewSecrets) await removeMcpSecrets(row, { keepInUse: true });
    throw staleMcpServerError();
  }

  await disposeMcpServer(userId, id);
  if (replacesSecrets) {
    await removeMcpSecrets({ id, transport: merged.transport, secretSlot }, { keepInUse: true });
  }
}

/**
 * Stores the secret values of a server, or refuses the save in words: what the
 * keychain said can name a path, so it goes to the log.
 */
export async function persistMcpSecrets(
  owner: McpSecretOwner,
  transport: McpServerSelect['transport'],
  values: Record<string, string>
): Promise<void> {
  try {
    await (transport === 'http' ? mcpHeaderSecrets : mcpEnvSecrets).persist(owner, values);
  } catch (error) {
    console.warn(`[mcp] The secret values of server "${owner.id}" could not be stored:`, error);
    throw new McpServerError(
      "The server was not saved, because the hub could not store its secret values. Check the keychain or credential manager on the hub's machine, then save again.",
      503,
      ERROR_CODES.SECRET_NOT_STORED
    );
  }
}

export async function removeMcpServer(
  db: Kysely<Database>,
  userId: string,
  id: string,
  writerId?: string
): Promise<DeleteMcpServerResponse> {
  const secretsLeft = await serverWriteLock.runExclusive(id, async () => {
    const row = await requireMcpServerRow(db, userId, id);
    await deleteMcpServerRow(db, userId, id);
    return await removeMcpSecrets(row);
  });
  await disposeMcpServer(userId, id);
  publishSettingsInvalidation(userId, 'mcp', writerId);
  return { ok: true, ...(secretsLeft && { secretsLeft }) };
}

/**
 * Explicit connection probe: connect and list tools under a hard cap. Failures
 * come back in the response body — an unreachable server is a result here,
 * not an exception.
 */
export async function testMcpServer(
  db: Kysely<Database>,
  userId: string,
  id: string
): Promise<TestMcpServerResponse> {
  const row = await requireMcpServerRow(db, userId, id);

  try {
    const tools = await withPromiseTimeout(
      () =>
        readFromServerRow(db, row, (handle) =>
          handle.listTools({ timeoutMs: TEST_MCP_SERVER_TIMEOUT_MS })
        ),
      `MCP server did not respond within ${TEST_MCP_SERVER_TIMEOUT_MS / 1000}s.`,
      TEST_MCP_SERVER_TIMEOUT_MS
    );
    return { ok: true, status: 'connected', tools };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const current = await getMcpServerRow(db, userId, id);
    // Never leave a half-open or still-connecting session behind a failed probe. After an
    // edit the session belongs to the new configuration, which this probe did not check.
    if (current?.updatedAt === row.updatedAt) {
      if (current.enabled) await failMcpServer(userId, id, message);
      else await disposeMcpServer(userId, id);
    }
    return { ok: false, status: 'error', error: message };
  }
}

export async function listMcpServerTools(
  db: Kysely<Database>,
  userId: string,
  id: string
): Promise<McpServerToolsResponse> {
  const row = await requireMcpServerRow(db, userId, id);

  let tools: McpToolDescriptor[];
  try {
    tools = await readFromServerRow(db, row, (handle) => handle.listTools());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new McpServerError(detail, 502, ERROR_CODES.PROVIDER_ERROR);
  }
  // Read after the server answered, which can take long enough for a switch to move.
  const saved = await listSavedToolSettings(db, userId);
  return {
    tools: tools.map((tool) => ({
      ...tool,
      enabled: saved.get(buildMcpToolName(row.slug, tool.name))?.enabled ?? true,
    })),
  };
}

/** Settings reads in progress per server, so the last one to end closes a session nobody keeps. */
const openServerReads = new Map<string, number>();

/**
 * Reads from a server for a person who looks at it. Chats do not use a disabled server, so its
 * session, and the process behind it, ends with the read. The row is read again at the end
 * because the switch can change meanwhile.
 *
 * @example const tools = await readFromServerRow(db, row, (handle) => handle.listTools());
 */
export async function readFromServerRow<T>(
  db: Kysely<Database>,
  row: McpServerSelect,
  read: (handle: McpClientHandle) => Promise<T>
): Promise<T> {
  openServerReads.set(row.id, (openServerReads.get(row.id) ?? 0) + 1);
  try {
    return await readFromMcpServer(row.userId, toMcpRuntimeConfig(row), read);
  } finally {
    const remaining = (openServerReads.get(row.id) ?? 1) - 1;
    if (remaining > 0) {
      openServerReads.set(row.id, remaining);
    } else {
      openServerReads.delete(row.id);
      const current = await getMcpServerRow(db, row.userId, row.id);
      if (!current?.enabled) await disposeMcpServer(row.userId, row.id);
    }
  }
}

export async function requireMcpServerRow(
  db: Kysely<Database>,
  userId: string,
  id: string
): Promise<McpServerSelect> {
  const row = await getMcpServerRow(db, userId, id);
  if (!row) {
    throw new McpServerError('MCP server not found.', 404, ERROR_CODES.NOT_FOUND);
  }
  return row;
}

async function toPublicServer(userId: string, row: McpServerSelect): Promise<McpServer> {
  const runtime = getMcpRuntimeStatus(userId, row.id);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    transport: row.transport,
    environmentId: row.environmentId,
    command: row.command,
    args: parseJsonStringArray(row.argsJson),
    env: parseJsonStringRecord(row.envJson),
    secretEnvNames: row.transport === 'stdio' ? await mcpEnvSecrets.listNames(row) : [],
    url: row.url,
    headerNames: row.transport === 'http' ? await mcpHeaderSecrets.listNames(row) : [],
    enabled: row.enabled !== 0,
    timeoutMs: row.timeoutMs,
    status: runtime.status,
    ...(runtime.error !== undefined && { statusError: runtime.error }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: serverRevision(row),
  };
}

function staleMcpServerError(): McpServerError {
  return new McpServerError(
    'The MCP server changed after this edit started. Reload it and apply your edit again.',
    409,
    ERROR_CODES.CONFLICT
  );
}

/**
 * Resolves the environment a server will be hosted on, defaulting to Local.
 *
 * A server bound to an environment the user does not own would be a session
 * opened on someone else's machine, so this is authorization, not validation.
 */
async function requireOwnedEnvironment(
  userId: string,
  environmentId: string | undefined
): Promise<string> {
  const requested = environmentId ?? LOCAL_ENVIRONMENT_ID;
  if (requested === LOCAL_ENVIRONMENT_ID) return requested;
  const environment = await environmentRepository.find(userId, requested);
  if (!environment) {
    throw new McpServerError(
      `Environment "${requested}" was not found.`,
      404,
      ERROR_CODES.NOT_FOUND
    );
  }
  return environment.id;
}
