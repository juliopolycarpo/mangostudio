import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { RemoteError } from '@mangostudio/protocol';
import type {
  CreateEnvironmentBody,
  Environment,
  EnvironmentUsage,
  RuntimeLifecycleView,
  UpdateEnvironmentBody,
} from '@mangostudio/shared/environments';
import {
  EnvironmentUsageSchema,
  RuntimeLifecycleViewSchema,
} from '@mangostudio/shared/environments';
import {
  RUNTIME_UPDATE_EXIT_CODE,
  type RuntimeUpdateCommitResult,
} from '@mangostudio/shared/runtime-contract';
import {
  RUNTIME_CONSENT_PRESETS,
  type RuntimeHealthReport,
  type RuntimePlatformId,
  type RuntimeSlot,
  runtimeSlotCurrentBinaryPath,
  runtimeSlotVersionBinaryPath,
} from '@mangostudio/shared/runtime-home';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { getHomeMangoDir, getVersion } from '../../../src/lib/config';
import {
  createEnvironmentService,
  type EnvironmentRuntimeEffects,
} from '../../../src/modules/environments/application/environment-service';
import {
  createRuntimeLifecycleService,
  type RuntimeLifecycleService,
} from '../../../src/modules/environments/application/runtime-lifecycle-service';
import { RUNTIME_CACHE_DIR_NAME } from '../../../src/modules/environments/domain/runtime-release-fetch';
import { createEnvironmentEntityRoutes } from '../../../src/modules/environments/http/environment-entity-routes';
import {
  type CreateEnvironmentRecord,
  createEnvironmentRepository,
  type UpdateEnvironmentRecord,
} from '../../../src/modules/environments/infrastructure/environment-repository';
import { registerActiveTurn } from '../../../src/modules/generation/application/active-turn-registry';
import { createLibraryBackupIndex } from '../../../src/modules/library/infrastructure/backup-index-repository';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../src/services/realtime/realtime-bus';
import { connectHttpRuntime } from '../../../src/services/runtime-client/connect-http-runtime';
import { RuntimeClient } from '../../../src/services/runtime-client/runtime-client';
import {
  RuntimeConnectionManager,
  type RuntimeConnectionManagerOptions,
  type RuntimeEnvironmentConnector,
} from '../../../src/services/runtime-client/runtime-connection-manager';
import { RuntimeDiscoveryCache } from '../../../src/services/runtime-client/runtime-discovery-cache';
import {
  persistRuntimeToken,
  setRuntimeTokenStoreForTests,
} from '../../../src/services/runtime-client/runtime-token-secrets';
import { DiagnosticWarnCapture, expectHubLogEntry } from '../../support/diagnostic-warn-capture';
import { insertTestChat, insertTestMessage, insertTestUser } from '../../support/factories';
import { connectFakeRuntime, type FakeRuntimeConnection } from '../../support/fake-runtime-host';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { InMemorySecretStore } from '../../support/mocks/mock-secret-store';
import { removeFixtureDir } from '../../support/remove-fixture-dir';
import {
  FakeRuntimeDefinition,
  fixedConsent,
  TEST_RUNTIME_MANIFEST,
} from '../../support/runtime-fixture';
import {
  resolveRustRuntimeBinary,
  rustRuntimeVersion,
  scratchMangoHome,
  skipWithoutRustBinary,
} from '../../support/rust-runtime-binary';
import { connectUntilListening, reserveEphemeralPort } from '../../support/rust-serve-dial';

const rustBinary = resolveRustRuntimeBinary();

const TEST_USER = {
  id: 'environment-entities-user',
  name: 'Environment Entities User',
  email: 'environment-entities@mangostudio.test',
};

let restoreAuth: (() => void) | null = null;
const tempHomes: string[] = [];
const rustChildren: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  restoreAuth?.();
  restoreAuth = null;
  await Promise.all(
    rustChildren.splice(0).map(async (child) => {
      child.kill();
      await child.exited;
    })
  );
  setRuntimeTokenStoreForTests(undefined);
  await getDb().deleteFrom('chats').where('userId', '=', TEST_USER.id).execute();
  await getDb().deleteFrom('library_backups').where('userId', '=', TEST_USER.id).execute();
  await getDb().deleteFrom('environments').where('userId', '=', TEST_USER.id).execute();
  await getDb().deleteFrom('user').where('id', '=', TEST_USER.id).execute();
  setRealtimeBusForTests(undefined);
  await Promise.all(
    tempHomes
      .splice(0)
      .map((home) => removeFixtureDir({ role: 'environment-entities', path: home }))
  );
});

function createTestApp(
  connectors: RuntimeConnectionManagerOptions['connectors'] = {},
  lifecycle?: RuntimeLifecycleService,
  runtimeEffects?: Partial<EnvironmentRuntimeEffects>,
  lifecycleFactory?: (manager: RuntimeConnectionManager) => RuntimeLifecycleService,
  discoveryCache?: RuntimeDiscoveryCache
) {
  const repository = createEnvironmentRepository(getDb());
  const manager = new RuntimeConnectionManager({
    resolveEnvironment: async (userId, environmentId) => {
      const row = await repository.find(userId, environmentId);
      return row;
    },
    connectors,
    ...(discoveryCache ? { discoveryCache } : {}),
  });
  // Byte removal writes to another machine, so the default wiring is never what
  // a test should reach: overriding it is how the removal matrix gets covered
  // without owning a WSL distribution.
  const service = createEnvironmentService(repository, manager, undefined, undefined, {
    hasActiveInstall: () => false,
    cancelActiveRun: () => false,
    // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
    removeRuntimeBytes: async () => undefined,
    ...runtimeEffects,
  });
  const { app, restore } = createAuthenticatedApiTestApp(
    TEST_USER,
    createEnvironmentEntityRoutes(
      service,
      undefined,
      lifecycle ??
        lifecycleFactory?.(manager) ??
        createRuntimeLifecycleService({
          manager,
          provisioner: {
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            ensure: async () => undefined,
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            removeSlotBytes: async () => undefined,
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            slotBytes: async () => null,
          },
        })
    )
  );
  restoreAuth = restore;
  return { app, repository, manager };
}

/**
 * The `runtime.health` answer a provisioned peer sends, built to the shared
 * schema. The routes below read `source`, `platformId`, `platform`, `slot`,
 * `allow` and `runtimeVersion` from it; everything else is only there to make
 * the report whole.
 *
 * `platformId: null` stands for a peer that predates the field: `platform`
 * and `arch` still arrive, but nothing names the exact release identity.
 *
 * @example
 * provisionedHealthReport({ runtimeVersion: '0.0.1-old', slot: 'wsl', platformId: 'linux-x64-musl' });
 */
function provisionedHealthReport(options: {
  readonly runtimeVersion: string;
  readonly slot: RuntimeSlot;
  readonly platformId: RuntimePlatformId | null;
}): RuntimeHealthReport {
  return {
    schemaVersion: 1,
    slot: options.slot,
    source: 'provisioned',
    runtimeVersion: options.runtimeVersion,
    version: options.runtimeVersion,
    binaryPath: null,
    digest: null,
    profile: 'full',
    allow: RUNTIME_CONSENT_PRESETS.full,
    setup: { state: 'configured' },
    platform: 'linux',
    arch: 'x64',
    ...(options.platformId ? { platformId: options.platformId } : {}),
    homeDir: '/home/test',
    shells: ['bash'],
    git: { available: false },
    lastError: null,
    audit: { enabled: false },
  };
}

interface FakeUpdateOptions {
  /** What `runtime.update.commit` answers: `scheduled` is a supervised peer. */
  readonly restart: RuntimeUpdateCommitResult['restart'];
  /** Awaited before a chunk is accepted; a test holds the transfer open here. */
  readonly beforeChunk?: (seq: number) => Promise<void>;
  /** Runs once the commit answer has had time to leave, the way a supervised peer exits. */
  readonly onRestart?: () => void;
  /**
   * Answers one step with this wire error instead of running it, the way the
   * runtime's guard does before any handler: nothing the step would have done
   * happens, and the staged session stays.
   */
  readonly refuse?: { readonly step: 'chunk' | 'commit'; readonly error: RemoteError };
}

/** What the fake update endpoint was asked to do. */
interface FakeUpdateRecord {
  begun: number;
  committed: number;
}

/**
 * `runtime.update.begin`/`chunk`/`commit` answered by the test. There is no
 * slot behind them: the cases using this assert what the hub does around a
 * transfer (reconnect, cancel, drop), not what a runtime does with the bytes.
 *
 * @example
 * const { handlers, record } = fakeUpdateHandlers({ restart: 'scheduled', onRestart: exit });
 */
function fakeUpdateHandlers(options: FakeUpdateOptions) {
  const record: FakeUpdateRecord = { begun: 0, committed: 0 };
  let begin: { version: string; digest: string } | undefined;
  const handlers = {
    'runtime.update.begin': (params: { version: string; digest: string }) => {
      record.begun += 1;
      begin = { version: params.version, digest: params.digest };
      return { sessionId: `fake-update-${record.begun}`, maxChunkBytes: 32 * 1024 };
    },
    'runtime.update.chunk': async (params: { seq: number; bytesBase64: string }) => {
      if (options.refuse?.step === 'chunk') throw options.refuse.error;
      await options.beforeChunk?.(params.seq);
      const size = Buffer.from(params.bytesBase64, 'base64').byteLength;
      return { acceptedBytes: size, receivedBytes: size };
    },
    'runtime.update.commit': (): RuntimeUpdateCommitResult => {
      if (options.refuse?.step === 'commit') throw options.refuse.error;
      if (!begin) throw new Error('runtime.update.commit arrived before runtime.update.begin');
      record.committed += 1;
      if (options.onRestart) setTimeout(options.onRestart, 20);
      return { version: begin.version, digest: begin.digest, restart: options.restart };
    },
  };
  return { handlers, record };
}

/**
 * A fake provisioned peer: a constructed health report, plus the update
 * endpoint when a case streams bytes to it.
 *
 * @example
 * const definition = provisionedFakeRuntime({ runtimeVersion: '0.0.1-old', slot: 'wsl' });
 */
function provisionedFakeRuntime(options: {
  readonly runtimeVersion: string;
  readonly slot?: RuntimeSlot;
  /** Defaults to the glibc x64 identity; `null` omits it. */
  readonly platformId?: RuntimePlatformId | null;
  readonly update?: ReturnType<typeof fakeUpdateHandlers>['handlers'];
}): FakeRuntimeDefinition {
  const slot = options.slot ?? 'host';
  const health = provisionedHealthReport({
    runtimeVersion: options.runtimeVersion,
    slot,
    platformId: options.platformId === undefined ? 'linux-x64' : options.platformId,
  });
  return new FakeRuntimeDefinition({
    runtimeVersion: options.runtimeVersion,
    manifest: { ...TEST_RUNTIME_MANIFEST, platform: health.platform, arch: health.arch },
    consent: fixedConsent(RUNTIME_CONSENT_PRESETS.full, slot),
    handlers: { 'runtime.health': () => health, ...options.update },
  });
}

/**
 * A connector that dials `definition` through the fake host.
 *
 * @example
 * createTestApp({ wsl: fakeConnector(definition) });
 */
function fakeConnector(
  definition: FakeRuntimeDefinition,
  onConnected?: (connection: FakeRuntimeConnection) => void
): RuntimeEnvironmentConnector {
  return async (_definition, onUnavailable) => {
    const connection = await connectFakeRuntime(definition, { hubVersion: 'dev' });
    onConnected?.(connection);
    return {
      client: new RuntimeClient(connection.hub, onUnavailable),
      close: () => connection.close(),
    };
  };
}

interface ProvisionedRustServe {
  readonly mangoHome: string;
  readonly baseUrl: string;
  readonly runtimeVersion: string;
  /** Resolves to the `serve` process's exit code. */
  readonly exited: Promise<number>;
  /** Where a committed update lands for this slot on this platform. */
  publishedBinaryPath(version: string): string;
}

/**
 * Serves the real Rust runtime from inside a scratch `MANGO_HOME` slot, and
 * stores the token an `http` environment dials it with.
 *
 * Running from the slot's version directory is what makes it report
 * `source: "provisioned"`, the one source the hub offers a live update to.
 * `serve` always answers as the `remote` slot and has no `current` until an
 * update publishes one. A binary running from a slot is the one a user service
 * relaunches, so a committed update answers `restart: "scheduled"` and the
 * process exits with the update code; nothing here relaunches it.
 *
 * @example
 * const peer = await serveProvisionedRustRuntime('http-live-update');
 */
async function serveProvisionedRustRuntime(environmentId: string): Promise<ProvisionedRustServe> {
  const mangoHome = await scratchMangoHome(environmentId);
  tempHomes.push(mangoHome);
  const runtimeVersion = rustRuntimeVersion(rustBinary.path);
  const installed = runtimeSlotVersionBinaryPath('remote', runtimeVersion, {
    mangoHome,
    platform: process.platform,
  });
  await mkdir(dirname(installed), { recursive: true });
  await copyFile(rustBinary.path, installed);

  const env = { ...process.env, MANGO_HOME: mangoHome };
  const setup = Bun.spawn({
    cmd: [installed, 'setup', '--slot', 'remote', '--profile', 'full'],
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [setupExit, setupStderr] = await Promise.all([
    setup.exited,
    new Response(setup.stderr).text(),
  ]);
  if (setupExit !== 0) {
    throw new Error(
      `expected "setup --slot remote --profile full" to exit 0 | received: ${setupExit} (${setupStderr.trim()})`
    );
  }

  const token = `${environmentId}-token`;
  const port = reserveEphemeralPort();
  const serve = Bun.spawn({
    cmd: [installed, 'serve', '--listen', `127.0.0.1:${port}`, '--token', 'env'],
    env: { ...env, MANGOSTUDIO_RUNTIME_SERVE_TOKEN: token },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  // Drained for the child's whole life, so a chatty runtime can never fill
  // the pipe and stall while a test is waiting on it.
  void new Response(serve.stderr).text();
  rustChildren.push(serve);
  const store = new InMemorySecretStore();
  setRuntimeTokenStoreForTests(store);
  await persistRuntimeToken(TEST_USER.id, environmentId, token, store);

  return {
    mangoHome,
    baseUrl: `http://127.0.0.1:${port}`,
    runtimeVersion,
    exited: serve.exited,
    publishedBinaryPath: (version) =>
      process.platform === 'win32'
        ? runtimeSlotVersionBinaryPath('remote', version, { mangoHome, platform: process.platform })
        : runtimeSlotCurrentBinaryPath('remote', { mangoHome, platform: process.platform }),
  };
}

/** Resolves to what is at `path`, or `absent` when nothing was published there. */
async function publishedAt(path: string): Promise<string> {
  return await readFile(path, 'utf8').catch(() => 'absent');
}

describe('environment entity routes', () => {
  it('lists virtual Local and isolates persisted environments by user', async () => {
    const { app, repository } = createTestApp();
    const other: CreateEnvironmentRecord = {
      id: 'other-box',
      userId: 'other-user',
      name: 'Other box',
      transportKind: 'stdio',
      config: {},
      enabled: true,
    };
    await repository.create(other);

    const response = await app.handle(new Request('http://localhost/environments'));
    const payload = (await response.json()) as Environment[];

    expect(response.status).toBe(200);
    expect(payload).toEqual([
      {
        id: 'local',
        name: 'Local',
        transportKind: 'in-process',
        config: {},
        enabled: true,
        allowInstalls: true,
        virtual: true,
        createdAt: null,
        updatedAt: null,
        status: { state: 'disconnected' },
        toolchain: { node: 'auto', bun: 'auto' },
      },
    ]);
  });

  it('creates, updates, reads, and removes a user-owned environment', async () => {
    const { app } = createTestApp();
    const createBody: CreateEnvironmentBody = {
      id: 'dev-box',
      name: 'Dev box',
      transportKind: 'stdio',
      config: { binaryPath: '/opt/mango-runtime', cwd: '/workspace' },
    };
    const created = await app.handle(jsonRequest('/environments', 'POST', createBody));
    expect(created.status).toBe(201);

    const updateBody: UpdateEnvironmentBody = {
      name: 'Build box',
      config: { binaryPath: '/opt/mango-runtime' },
      enabled: false,
    };
    const updated = await app.handle(jsonRequest('/environments/dev-box', 'PUT', updateBody));
    const updatedPayload = (await updated.json()) as Environment;
    expect(updated.status).toBe(200);
    expect(updatedPayload).toMatchObject({
      id: 'dev-box',
      name: 'Build box',
      config: { binaryPath: '/opt/mango-runtime' },
      enabled: false,
      virtual: false,
    });

    const read = await app.handle(new Request('http://localhost/environments/dev-box'));
    expect(read.status).toBe(200);

    const removed = await app.handle(jsonRequest('/environments/dev-box', 'DELETE'));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ success: true });

    const missing = await app.handle(new Request('http://localhost/environments/dev-box'));
    expect(missing.status).toBe(404);
  });

  /*
    Chats and MCP servers block a delete because they address the machine and
    would be left pointing at nothing. The library backup index is a listing
    cache, not a reference: it goes with the environment, or the backups page
    keeps a machine nobody can ever connect again.
  */
  it('drops the library backup index rows of a machine it removes', async () => {
    const { app } = createTestApp();
    await app.handle(
      jsonRequest('/environments', 'POST', {
        id: 'cache-box',
        name: 'Cache box',
        transportKind: 'stdio',
        config: { binaryPath: '/opt/mango-runtime' },
      } satisfies CreateEnvironmentBody)
    );
    await createLibraryBackupIndex().record(TEST_USER.id, [
      {
        environmentId: 'cache-box',
        backupId: '2026-08-05T10-00-00.000Z-abcdef',
        createdAtMs: 1,
        sizeBytes: 10,
        pinned: false,
        operation: 'propagation',
      },
    ]);

    const removed = await app.handle(jsonRequest('/environments/cache-box', 'DELETE'));

    expect(removed.status).toBe(200);
    expect(await createLibraryBackupIndex().list(TEST_USER.id)).toEqual([]);
  });

  it('validates transport config on create and update', async () => {
    const { app, repository } = createTestApp();
    const invalidCreate = await app.handle(
      jsonRequest('/environments', 'POST', {
        id: 'unsafe',
        name: 'Unsafe',
        transportKind: 'stdio',
        config: { command: 'sh -c arbitrary' },
      })
    );
    expect(invalidCreate.status).toBe(422);

    await repository.create({
      id: 'safe',
      userId: TEST_USER.id,
      name: 'Safe',
      transportKind: 'stdio',
      config: {},
      enabled: true,
    });
    const invalidUpdate: UpdateEnvironmentRecord = { config: { command: 'unsafe' } };
    const update = await app.handle(jsonRequest('/environments/safe', 'PUT', invalidUpdate));
    expect(update.status).toBe(400);
    expect(await update.json()).toMatchObject({ code: 'VALIDATION' });
  });

  it('stores the user a container runs as, and keeps an environment saved without one', async () => {
    const { app, repository } = createTestApp();
    await repository.create({
      id: 'older',
      userId: TEST_USER.id,
      name: 'Older',
      transportKind: 'container',
      config: { image: 'node:22' },
      enabled: true,
    });
    const put = async (config: Record<string, unknown>) =>
      await app.handle(jsonRequest('/environments/older', 'PUT', { config }));

    const listed = await app.handle(new Request('http://localhost/environments'));
    expect(await listed.json()).toContainEqual(
      expect.objectContaining({ id: 'older', config: { image: 'node:22' } })
    );

    const chosen = { image: 'node:22', runAs: '1000:1000' };
    const saved = await put(chosen);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ config: chosen });

    const refused = await put({ image: 'node:22', runAs: '1000 --privileged' });
    expect(refused.status).toBe(400);
  });

  it('keeps Local virtual and immutable', async () => {
    const { app } = createTestApp();
    const create = await app.handle(
      jsonRequest('/environments', 'POST', {
        id: 'local',
        name: 'Replacement',
        transportKind: 'stdio',
        config: {},
      })
    );
    const disable = await app.handle(jsonRequest('/environments/local', 'PUT', { enabled: false }));
    const remove = await app.handle(jsonRequest('/environments/local', 'DELETE'));

    expect(create.status).toBe(409);
    expect(disable.status).toBe(409);
    expect(remove.status).toBe(409);
  });

  it('rejects removal while a chat still references the environment', async () => {
    const { app, repository } = createTestApp();
    await repository.create({
      id: 'active-box',
      userId: TEST_USER.id,
      name: 'Active box',
      transportKind: 'stdio',
      config: {},
      enabled: true,
    });
    await insertTestUser(TEST_USER);
    await insertTestChat(TEST_USER.id, {
      id: 'environment-chat',
      title: 'Environment chat',
      environmentId: 'active-box',
    });

    const response = await app.handle(jsonRequest('/environments/active-box', 'DELETE'));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'CONFLICT',
      error: 'Environment "active-box" is still used by one or more chats or MCP servers.',
    });
    expect(await repository.find(TEST_USER.id, 'active-box')).not.toBeNull();
  });

  it('names the chats and MCP servers that keep an environment from being removed', async () => {
    const { app, repository } = createTestApp();
    const environment = {
      userId: TEST_USER.id,
      name: 'Active box',
      transportKind: 'stdio' as const,
      config: {},
      enabled: true,
    };
    await repository.create({ ...environment, id: 'active-box' });
    await repository.create({ ...environment, id: 'other-box' });
    await insertTestUser(TEST_USER);
    for (let index = 1; index <= 7; index += 1) {
      await insertTestChat(TEST_USER.id, {
        id: `chat-${index}`,
        title: `Chat ${index}`,
        environmentId: 'active-box',
        updatedAt: index,
      });
    }
    await insertTestMessage('chat-7');
    await insertTestMessage('chat-1');
    await insertTestChat(TEST_USER.id, { id: 'elsewhere', environmentId: 'other-box' });
    await getDb()
      .insertInto('mcp_servers')
      .values({
        id: 'mcp-1',
        userId: TEST_USER.id,
        environmentId: 'active-box',
        name: 'Files',
        slug: 'files',
        transport: 'stdio',
        command: 'files-mcp',
        argsJson: '[]',
        envJson: '{}',
        url: null,
        enabled: 0,
        timeoutMs: null,
        createdAt: 1,
        updatedAt: 1,
      })
      .execute();

    const response = await app.handle(jsonRequest('/environments/active-box/usage', 'GET'));
    const usage = (await response.json()) as EnvironmentUsage;

    expect(response.status).toBe(200);
    expect(Value.Check(EnvironmentUsageSchema, usage)).toBe(true);
    expect(usage).toEqual({
      chats: {
        total: 7,
        withoutMessages: 5,
        named: [7, 6, 5, 4, 3].map((index) => ({
          id: `chat-${index}`,
          title: `Chat ${index}`,
          hasMessages: index === 7,
        })),
      },
      mcpServers: { total: 1, named: [{ id: 'mcp-1', name: 'Files' }] },
    });

    const refusal = await app.handle(jsonRequest('/environments/active-box', 'DELETE'));
    expect(await refusal.json()).toMatchObject({ details: { reason: 'still-used' } });
    const unknown = await app.handle(jsonRequest('/environments/no-such-box/usage', 'GET'));
    expect(unknown.status).toBe(404);
  });

  it('drops a live connection when the transport it was opened from changes', async () => {
    let closeCalls = 0;
    const { app, manager } = createTestApp({
      stdio: () =>
        Promise.resolve({
          client: {
            manifest: {
              platform: process.platform,
              arch: process.arch,
              pathStyle: process.platform === 'win32' ? 'win32' : 'posix',
              homeDir: '/home/test',
              shells: ['bash'],
              git: { available: true },
              features: {
                tools: true,
                git: true,
                probing: false,
                mcp: false,
                library: false,
                checkpoints: true,
              },
            },
          } as RuntimeClient,
          close: () => {
            closeCalls += 1;
          },
        }),
    });

    const createBody: CreateEnvironmentBody = {
      id: 'repoint-box',
      name: 'Repoint box',
      transportKind: 'stdio',
      config: { binaryPath: '/opt/mango-runtime' },
    };
    await app.handle(jsonRequest('/environments', 'POST', createBody));
    const connected = await app.handle(jsonRequest('/environments/repoint-box/connect', 'POST'));
    expect(connected.status).toBe(200);
    expect(manager.getStatus(TEST_USER.id, 'repoint-box').state).toBe('connected');

    const repointed = await app.handle(
      jsonRequest('/environments/repoint-box', 'PUT', {
        config: { binaryPath: '/opt/other-runtime' },
      } satisfies UpdateEnvironmentBody)
    );

    // Otherwise the response advertises the new binary while every tool call
    // keeps reaching the process opened from the old one.
    expect(repointed.status).toBe(200);
    expect((await repointed.json()) as Environment).toMatchObject({
      config: { binaryPath: '/opt/other-runtime' },
      status: { state: 'disconnected' },
    });
    expect(closeCalls).toBe(1);
  });

  it('keeps a live connection when a rejected update persists nothing', async () => {
    let closeCalls = 0;
    const { app, manager } = createTestApp({
      stdio: () =>
        Promise.resolve({
          client: {
            manifest: {
              platform: process.platform,
              arch: process.arch,
              pathStyle: process.platform === 'win32' ? 'win32' : 'posix',
              homeDir: '/home/test',
              shells: ['bash'],
              git: { available: true },
              features: {
                tools: true,
                git: true,
                probing: false,
                mcp: false,
                library: false,
                checkpoints: true,
              },
            },
          } as RuntimeClient,
          close: () => {
            closeCalls += 1;
          },
        }),
    });

    await app.handle(
      jsonRequest('/environments', 'POST', {
        id: 'stable-box',
        name: 'Stable box',
        transportKind: 'stdio',
        config: { binaryPath: '/opt/mango-runtime' },
      } satisfies CreateEnvironmentBody)
    );
    await app.handle(jsonRequest('/environments/stable-box/connect', 'POST'));

    const rejected = await app.handle(
      jsonRequest('/environments/stable-box', 'PUT', { config: { binaryPath: 42 } })
    );

    expect(rejected.status).toBe(400);
    expect(closeCalls).toBe(0);
    expect(manager.getStatus(TEST_USER.id, 'stable-box').state).toBe('connected');
  });

  it('answers an unavailable transport connection with the fixed 503, not the manager text', async () => {
    const { app, repository } = createTestApp();
    await repository.create({
      id: 'future',
      userId: TEST_USER.id,
      name: 'Future',
      transportKind: 'stdio',
      config: {},
      enabled: true,
    });

    const response = await app.handle(jsonRequest('/environments/future/connect', 'POST'));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      code: 'ENVIRONMENT_UNAVAILABLE',
      error: 'The environment is unavailable.',
      details: { reason: 'unavailable' },
    });
    expect(JSON.stringify(body)).not.toContain('transport is not available');
  });

  // #792: a cold pull is bounded at half an hour. The request has to come back
  // long before that, saying what it left running.
  it('answers a connect that started an image pull without waiting for it', async () => {
    let cancelled: AbortSignal | undefined;
    const { app, repository, manager } = createTestApp({
      container: (_definition, _onUnavailable, context) => {
        context.report('pulling');
        cancelled = context.signal;
        // Never settles: the pull is still running when the route answers.
        return new Promise<never>(() => undefined);
      },
    });
    await repository.create({
      id: 'cold-image',
      userId: TEST_USER.id,
      name: 'Cold image',
      transportKind: 'container',
      config: { image: 'node:22' },
      enabled: true,
    });

    const response = await app.handle(jsonRequest('/environments/cold-image/connect', 'POST'));

    expect(response.status).toBe(200);
    expect((await response.json()) as Environment).toMatchObject({
      status: { state: 'connecting', pullingImage: true },
    });
    expect(manager.getStatus(TEST_USER.id, 'cold-image').pullingImage).toBe(true);

    // And the download is owned rather than abandoned: disconnecting stops it.
    await app.handle(jsonRequest('/environments/cold-image/disconnect', 'POST'));
    expect(cancelled?.aborted).toBe(true);
  });

  it('reports a connect against a vanished environment as missing, not conflicting', async () => {
    const { app, repository } = createTestApp({
      stdio: async (definition) => {
        // Stands in for the window between the route's existence check and the
        // manager's own lookup: the row is gone by the time the transport opens.
        await repository.remove(TEST_USER.id, definition.id);
        throw new Error('runtime exited');
      },
    });
    await repository.create({
      id: 'vanishing',
      userId: TEST_USER.id,
      name: 'Vanishing',
      transportKind: 'stdio',
      config: {},
      enabled: true,
    });

    const response = await app.handle(jsonRequest('/environments/vanishing/connect', 'POST'));

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('publishes user-scoped invalidations after persisted entity changes', async () => {
    const bus = createRealtimeBus();
    const events: string[] = [];
    setRealtimeBusForTests(bus);
    bus.subscribe(TEST_USER.id, (event) => events.push(event.topic));
    const { app } = createTestApp();

    await app.handle(
      jsonRequest('/environments', 'POST', {
        id: 'event-box',
        name: 'Event box',
        transportKind: 'stdio',
        config: {},
      })
    );
    await app.handle(jsonRequest('/environments/event-box', 'PUT', { name: 'Renamed box' }));
    await app.handle(jsonRequest('/environments/event-box', 'DELETE'));

    expect(events).toEqual(['environments', 'environments', 'environments']);
  });

  it('returns a runtime lifecycle view for Local and WSL', async () => {
    const { app, repository } = createTestApp();
    await repository.create({
      id: 'wsl-box',
      userId: TEST_USER.id,
      name: 'WSL box',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });

    const local = await app.handle(new Request('http://localhost/environments/local/runtime'));
    expect(local.status).toBe(200);
    const localView = (await local.json()) as RuntimeLifecycleView;
    expect(Value.Check(RuntimeLifecycleViewSchema, localView)).toBe(true);
    expect(localView.actions).toEqual([]);

    const wsl = await app.handle(new Request('http://localhost/environments/wsl-box/runtime'));
    expect(wsl.status).toBe(200);
    const wslView = (await wsl.json()) as RuntimeLifecycleView;
    expect(Value.Check(RuntimeLifecycleViewSchema, wslView)).toBe(true);
    // Never connected, so no platform has been reported yet: `download` would
    // reject the click with "connect it once" the instant somebody pressed
    // it, so the action list withholds it until there is an identity to stage.
    expect(wslView.actions).toEqual(['install', 'reinstall', 'upgrade']);
    expect(wslView.stagedRuntime).toBeUndefined();
  });

  // `linux-x64` glibc and `linux-x64-musl` are different release assets. A
  // peer that predates `platformId` (or whose probe could not resolve one)
  // reports `platform`/`arch` alone, and those two fields cannot tell musl
  // from glibc — guessing glibc here would stage (and describe as "the
  // matching runtime") a binary that will not run on an actually-musl machine.
  it('withholds staging for a connected Linux peer with no exact platform identity', async () => {
    const originalVersion = process.env.VERSION;
    process.env.VERSION = '9.9.9-test';
    try {
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'wsl',
        platformId: null,
      });
      const { app, repository, manager } = createTestApp({
        wsl: fakeConnector(definition),
      });
      await repository.create({
        id: 'wsl-no-platform-id',
        userId: TEST_USER.id,
        name: 'WSL no platform id',
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'wsl-no-platform-id');
      await manager.refreshManifest(TEST_USER.id, 'wsl-no-platform-id');

      const response = await app.handle(
        new Request('http://localhost/environments/wsl-no-platform-id/runtime')
      );
      expect(response.status).toBe(200);
      const view = (await response.json()) as RuntimeLifecycleView;
      expect(view.health?.platformId).toBeUndefined();
      expect(view.health?.platform).toBe('linux');
      expect(view.actions).not.toContain('download');
      expect(view.stagedRuntime).toBeUndefined();
      await manager.closeAll();
    } finally {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    }
  });

  it('starts a WSL runtime install and streams SSE exit', async () => {
    let ensured = false;
    const { app, repository } = createTestApp(
      {},
      createRuntimeLifecycleService({
        provisioner: {
          ensure: async () => {
            ensured = true;
            await Promise.resolve();
          },
          // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
          removeSlotBytes: async () => undefined,
          // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
          slotBytes: async () => null,
        },
      })
    );
    await repository.create({
      id: 'wsl-install',
      userId: TEST_USER.id,
      name: 'WSL install',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });

    const started = await app.handle(
      jsonRequest('/environments/wsl-install/runtime/install', 'POST', { action: 'install' })
    );
    expect(started.status).toBe(200);
    const { runId } = (await started.json()) as { runId: string };
    expect(runId.length).toBeGreaterThan(0);

    const log = await app.handle(
      new Request(`http://localhost/environments/wsl-install/runtime/runs/${runId}/log`)
    );
    expect(log.status).toBe(200);
    expect(log.headers.get('Content-Type')).toContain('text/event-stream');

    const body = await log.text();
    expect(body).toContain('"type":"exit"');
    expect(body).toContain('"status":"succeeded"');
    expect(ensured).toBe(true);
  });

  describe('an out-of-band upgrade of a connected environment', () => {
    const NEW_VERSION = '9.9.9-test';
    const originalVersion = process.env.VERSION;

    beforeEach(() => {
      process.env.VERSION = NEW_VERSION;
    });

    afterEach(() => {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    });

    /**
     * A connected SSH environment on runtime 9.9.8 whose host already has the new
     * bytes on disk, so the push succeeds and every later dial meets 9.9.9.
     */
    async function connectOutdatedSshEnvironment(environmentId: string) {
      let dials = 0;
      const outdated = fakeConnector(provisionedFakeRuntime({ runtimeVersion: '9.9.8-test' }));
      const upgraded = fakeConnector(provisionedFakeRuntime({ runtimeVersion: NEW_VERSION }));
      const { app, repository, manager } = createTestApp(
        {
          ssh: (...dial) => {
            dials += 1;
            return dials === 1 ? outdated(...dial) : upgraded(...dial);
          },
        },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            commandRunner: () => () =>
              Promise.resolve({ stdout: NEW_VERSION, stderr: '', exitCode: 0 }),
          })
      );
      await insertTestUser(TEST_USER);
      await repository.create({
        id: environmentId,
        userId: TEST_USER.id,
        name: 'Build box',
        transportKind: 'ssh',
        config: { host: 'build-box.test' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, environmentId);
      await manager.refreshManifest(TEST_USER.id, environmentId);

      const upgrade = async (): Promise<string> => {
        const started = await app.handle(
          jsonRequest(`/environments/${environmentId}/runtime/install`, 'POST', {
            action: 'upgrade',
          })
        );
        expect(started.status).toBe(200);
        const { runId } = (await started.json()) as { runId: string };
        const log = await app.handle(
          new Request(`http://localhost/environments/${environmentId}/runtime/runs/${runId}/log`)
        );
        return await log.text();
      };
      return {
        manager,
        upgrade,
        runningVersion: () => manager.getStatus(TEST_USER.id, environmentId).runtimeVersion,
      };
    }

    it('replaces the live connection, so the environment runs the new runtime', async () => {
      const { manager, upgrade, runningVersion } =
        await connectOutdatedSshEnvironment('ssh-connected-upgrade');
      expect(runningVersion()).toBe('9.9.8-test');

      const log = await upgrade();

      expect(log).toContain('"status":"succeeded"');
      expect(runningVersion()).toBe(NEW_VERSION);
      expect(log).toContain(`is connected on runtime ${NEW_VERSION}`);
      await manager.closeAll();
    });

    it('keeps the connection while a reply uses it, and says so', async () => {
      const environmentId = 'ssh-busy-upgrade';
      const { manager, upgrade, runningVersion } =
        await connectOutdatedSshEnvironment(environmentId);
      const chat = await insertTestChat(TEST_USER.id, { environmentId });
      const release = registerActiveTurn(`reply-of-${chat.id}`, {
        userId: TEST_USER.id,
        chatId: chat.id,
        abort: () => undefined,
      });
      try {
        const log = await upgrade();

        expect(log).toContain('"status":"succeeded"');
        expect(log).toContain('because of work running on it: 1 running reply');
        expect(runningVersion()).toBe('9.9.8-test');
      } finally {
        release();
        await manager.closeAll();
      }
    });
  });

  it('keeps a connected WSL upgrade on the out-of-band provisioner path', async () => {
    let ensured = false;
    const definition = provisionedFakeRuntime({ runtimeVersion: '0.0.1-legacy', slot: 'wsl' });
    const { app, repository, manager } = createTestApp(
      {
        wsl: fakeConnector(definition),
      },
      undefined,
      undefined,
      (runtimeManager) =>
        createRuntimeLifecycleService({
          manager: runtimeManager,
          provisioner: {
            ensure: () => {
              ensured = true;
              return Promise.resolve();
            },
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            removeSlotBytes: async () => undefined,
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            slotBytes: async () => null,
          },
          loadRuntimeAsset: () => {
            throw new Error('live update asset loading must not run for WSL');
          },
        })
    );
    await repository.create({
      id: 'wsl-connected-upgrade',
      userId: TEST_USER.id,
      name: 'Connected WSL',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'wsl-connected-upgrade');
    await manager.refreshManifest(TEST_USER.id, 'wsl-connected-upgrade');

    const started = await app.handle(
      jsonRequest('/environments/wsl-connected-upgrade/runtime/install', 'POST', {
        action: 'upgrade',
      })
    );
    expect(started.status).toBe(200);
    const { runId } = (await started.json()) as { runId: string };
    const log = await app.handle(
      new Request(`http://localhost/environments/wsl-connected-upgrade/runtime/runs/${runId}/log`)
    );

    expect(await log.text()).toContain('"status":"succeeded"');
    expect(ensured).toBe(true);
    await manager.closeAll();
  });

  // Declining the install is not declining the download. The bytes are the
  // expensive, checksum-verified half of a provision; staging them costs the
  // target machine nothing and leaves somebody able to finish by hand.
  it('stages a verified runtime in the hub cache without touching the machine', async () => {
    const originalVersion = process.env.VERSION;
    // A checkout publishes no release to download from.
    process.env.VERSION = '9.9.9-test';
    try {
      let ensured = false;
      let loadedPlatformId: string | undefined;
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'wsl',
        platformId: 'linux-x64-musl',
      });
      const { app, repository, manager } = createTestApp(
        {
          wsl: fakeConnector(definition),
        },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            provisioner: {
              ensure: () => {
                ensured = true;
                return Promise.resolve();
              },
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              removeSlotBytes: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              slotBytes: async () => null,
            },
            loadRuntimeAsset: (platformId) => {
              loadedPlatformId = platformId;
              return Promise.resolve({
                bytes: new TextEncoder().encode('verified-runtime-binary'),
                digest: 'sha256:0',
                fromArchive: false as const,
                cached: true,
                offlineCache: false,
              });
            },
          })
      );
      await repository.create({
        id: 'wsl-staged-download',
        userId: TEST_USER.id,
        name: 'Staged download',
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'wsl-staged-download');
      await manager.refreshManifest(TEST_USER.id, 'wsl-staged-download');

      const started = await app.handle(
        jsonRequest('/environments/wsl-staged-download/runtime/install', 'POST', {
          action: 'download',
        })
      );
      expect(started.status).toBe(200);
      const { runId } = (await started.json()) as { runId: string };
      const log = await app.handle(
        new Request(`http://localhost/environments/wsl-staged-download/runtime/runs/${runId}/log`)
      );
      const body = await log.text();

      expect(body).toContain('"status":"succeeded"');
      // The exact release identity, libc variant included — not `linux-x64`.
      expect(loadedPlatformId).toBe('linux-x64-musl');
      // The documented cache location, and a checksum line to check it with.
      expect(body).toContain('runtime-cache');
      expect(body).toContain('mangostudio-runtime-9.9.9-test-linux-x64-musl');
      // Shaped for the hub's own shell: a stock Windows hub has no sha256sum.
      expect(body).toContain(process.platform === 'win32' ? 'Get-FileHash' : 'sha256sum -c -');
      // Nothing reached the distribution. `ensure` is the only path that writes
      // bytes into a WSL slot, so its not having run is the whole claim.
      expect(ensured).toBe(false);
      await manager.closeAll();
    } finally {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    }
  });

  // Regression: on the archive-fallback branch the run named the cache
  // *directory* and printed no verify line at all — so the one thing staging
  // exists to produce, a path plus a command to check it with, went missing
  // exactly when the fallback fired. The raw asset it would otherwise have
  // named is not on disk in this case; only the archive is.
  it('names the archive it staged, and a checksum line for it, on the fallback path', async () => {
    const originalVersion = process.env.VERSION;
    process.env.VERSION = '9.9.9-test';
    try {
      const bytes = new TextEncoder().encode('verified-platform-archive');
      const hash = createHash('sha256').update(bytes).digest('hex');
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'wsl',
        platformId: 'linux-x64-musl',
      });
      const { app, repository, manager } = createTestApp(
        {
          wsl: fakeConnector(definition),
        },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            provisioner: {
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              ensure: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              removeSlotBytes: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              slotBytes: async () => null,
            },
            // What a release that publishes no standalone runtime for this
            // platform leaves in the cache: the platform archive instead.
            loadRuntimeAsset: () =>
              Promise.resolve({
                bytes,
                digest: `sha256:${hash}`,
                fromArchive: true as const,
                cached: true,
                offlineCache: false,
              }),
          })
      );
      await repository.create({
        id: 'wsl-staged-download-archive',
        userId: TEST_USER.id,
        name: 'Staged download archive fallback',
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'wsl-staged-download-archive');
      await manager.refreshManifest(TEST_USER.id, 'wsl-staged-download-archive');

      const started = await app.handle(
        jsonRequest('/environments/wsl-staged-download-archive/runtime/install', 'POST', {
          action: 'download',
        })
      );
      expect(started.status).toBe(200);
      const { runId } = (await started.json()) as { runId: string };
      const log = await app.handle(
        new Request(
          `http://localhost/environments/wsl-staged-download-archive/runtime/runs/${runId}/log`
        )
      );
      const body = await log.text();
      // Only what the run reported *after* the download settled. The opening
      // line names the raw asset legitimately — that is what the hub set out to
      // fetch, before the release turned out not to publish it.
      const [, ...reported] = body
        .split('\n\n')
        .flatMap((frame) =>
          frame.startsWith('data: ')
            ? [JSON.parse(frame.slice('data: '.length)) as { line?: string }]
            : []
        )
        .flatMap((event) => event.line ?? []);

      expect(body).toContain('"status":"succeeded"');
      // The file that is actually there, named in full — not just its directory.
      const archivePath = join(
        homedir(),
        '.mango/runtime-cache/9.9.9-test/mangostudio-9.9.9-test-linux-x64-musl.tar.gz'
      );
      expect(reported[0]).toContain(archivePath);
      // A checksum line, pinned to the digest this run just verified rather
      // than to a SHA256SUMS fetch a rolling tag can outrun, and checking the
      // archive where it actually landed.
      expect(reported[1]).toBe(
        process.platform === 'win32'
          ? `if ((Get-FileHash "${archivePath}" -Algorithm SHA256).Hash -ne "${hash}") { throw 'checksum mismatch' } else { 'OK' }`
          : `echo "${hash}  ${archivePath}" | sha256sum -c -`
      );
      // The raw runtime asset was never published for this platform, so nothing
      // the run reports may claim it is on disk.
      expect(reported.join('\n')).not.toContain('mangostudio-runtime-9.9.9-test');
      await manager.closeAll();
    } finally {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    }
  });

  // The download-only action's whole point is a file left on disk. A hub
  // that cannot write its cache dir (full disk, permissions) must not report
  // success for bytes that only ever existed in memory.
  it('fails staging when the verified bytes cannot be written to the hub cache', async () => {
    const originalVersion = process.env.VERSION;
    process.env.VERSION = '9.9.9-test';
    try {
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'wsl',
        platformId: 'linux-x64-musl',
      });
      const { app, repository, manager } = createTestApp(
        {
          wsl: fakeConnector(definition),
        },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            provisioner: {
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              ensure: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              removeSlotBytes: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              slotBytes: async () => null,
            },
            loadRuntimeAsset: () =>
              Promise.resolve({
                bytes: new TextEncoder().encode('verified-runtime-binary'),
                digest: 'sha256:0',
                fromArchive: false as const,
                cached: false,
                offlineCache: false,
              }),
          })
      );
      await repository.create({
        id: 'wsl-staged-download-cache-failure',
        userId: TEST_USER.id,
        name: 'Staged download cache failure',
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'wsl-staged-download-cache-failure');
      await manager.refreshManifest(TEST_USER.id, 'wsl-staged-download-cache-failure');

      let body = '';
      const logged = await new DiagnosticWarnCapture().during(async () => {
        const started = await app.handle(
          jsonRequest('/environments/wsl-staged-download-cache-failure/runtime/install', 'POST', {
            action: 'download',
          })
        );
        expect(started.status).toBe(200);
        const { runId } = (await started.json()) as { runId: string };
        const log = await app.handle(
          new Request(
            `http://localhost/environments/wsl-staged-download-cache-failure/runtime/runs/${runId}/log`
          )
        );
        body = await log.text();
      });

      expect(body).toContain('"status":"failed"');
      expect(body).not.toContain('Verified and cached');
      // Regression (#2340): the failure line named the hub's cache directory. The
      // path is the product of a successful download, but a failed write stages
      // nothing, so only the hub log keeps it.
      const cacheDir = join(getHomeMangoDir(), RUNTIME_CACHE_DIR_NAME);
      expect(
        body.includes(JSON.stringify(cacheDir).slice(1, -1)),
        `(cache write failure): expected a stream without "${cacheDir}" | received: ${body}`
      ).toBe(false);
      expectHubLogEntry(logged, 'runtime_cache_write_failed', {
        fields: {
          environmentId: 'wsl-staged-download-cache-failure',
          reason: 'cache-write-failed',
        },
        fragment: cacheDir,
      });
      await manager.closeAll();
    } finally {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    }
  });

  // Before the run signal reached the loader, cancelling here only took effect
  // once the (up to 300s) download settled on its own: the run stayed active
  // and an immediate retry saw a conflict despite the cancel having "worked".
  it('cancels a staged download instead of waiting for it to finish on its own', async () => {
    const originalVersion = process.env.VERSION;
    process.env.VERSION = '9.9.9-test';
    try {
      let sawSignal: AbortSignal | undefined;
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'wsl',
        platformId: 'linux-x64-musl',
      });
      let lifecycle: RuntimeLifecycleService | undefined;
      const { app, repository, manager } = createTestApp(
        {
          wsl: fakeConnector(definition),
        },
        undefined,
        undefined,
        (runtimeManager) => {
          lifecycle = createRuntimeLifecycleService({
            manager: runtimeManager,
            provisioner: {
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              ensure: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              removeSlotBytes: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              slotBytes: async () => null,
            },
            loadRuntimeAsset: (_platformId, options) => {
              sawSignal = options?.signal;
              return new Promise((_resolve, reject) => {
                options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
                  once: true,
                });
              });
            },
          });
          return lifecycle;
        }
      );
      await repository.create({
        id: 'wsl-cancel-download',
        userId: TEST_USER.id,
        name: 'WSL cancel download',
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'wsl-cancel-download');
      await manager.refreshManifest(TEST_USER.id, 'wsl-cancel-download');

      const started = await app.handle(
        jsonRequest('/environments/wsl-cancel-download/runtime/install', 'POST', {
          action: 'download',
        })
      );
      expect(started.status).toBe(200);
      const { runId } = (await started.json()) as { runId: string };
      const log = await app.handle(
        new Request(`http://localhost/environments/wsl-cancel-download/runtime/runs/${runId}/log`)
      );

      const cancelled = await app.handle(
        jsonRequest(`/environments/wsl-cancel-download/runtime/runs/${runId}/cancel`, 'POST')
      );
      expect(cancelled.status).toBe(200);
      expect(await log.text()).toContain('"status":"cancelled"');
      // Not just that the run ended, but that the loader was the one told to stop.
      expect(sawSignal?.aborted).toBe(true);
      expect(lifecycle?.hasActiveInstall(TEST_USER.id, 'wsl-cancel-download')).toBe(false);
      await manager.closeAll();
    } finally {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    }
  });

  // #798: a download registers a run so nothing else writes to the same log
  // stream, which is not the same thing as the environment being mid-mutation.
  // It used to be read as both, so pressing Download locked editing and
  // deleting for the length of the download.
  it('keeps a staged download from locking the environment out of editing', async () => {
    const originalVersion = process.env.VERSION;
    process.env.VERSION = '9.9.9-test';
    try {
      let sawSignal: AbortSignal | undefined;
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'wsl',
        platformId: 'linux-x64-musl',
      });
      let lifecycle: RuntimeLifecycleService | undefined;
      const { app, repository, manager } = createTestApp(
        {
          wsl: fakeConnector(definition),
        },
        undefined,
        {
          // The real answers, read through the lifecycle service this app
          // builds below — the point of the test is which runs count.
          hasActiveInstall: (userId, id) => lifecycle?.hasActiveInstall(userId, id) ?? false,
          cancelActiveRun: (userId, id) => lifecycle?.cancelForEnvironment(userId, id) ?? false,
        },
        (runtimeManager) => {
          lifecycle = createRuntimeLifecycleService({
            manager: runtimeManager,
            provisioner: {
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              ensure: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              removeSlotBytes: async () => undefined,
              // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
              slotBytes: async () => null,
            },
            loadRuntimeAsset: (_platformId, options) => {
              sawSignal = options?.signal;
              return new Promise((_resolve, reject) => {
                options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
                  once: true,
                });
              });
            },
          });
          return lifecycle;
        }
      );
      await repository.create({
        id: 'wsl-download-lock',
        userId: TEST_USER.id,
        name: 'WSL download lock',
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'wsl-download-lock');
      await manager.refreshManifest(TEST_USER.id, 'wsl-download-lock');

      const started = await app.handle(
        jsonRequest('/environments/wsl-download-lock/runtime/install', 'POST', {
          action: 'download',
        })
      );
      expect(started.status).toBe(200);

      // A second run of any kind is still refused: one run owns the stream.
      const second = await app.handle(
        jsonRequest('/environments/wsl-download-lock/runtime/install', 'POST', {
          action: 'install',
        })
      );
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({
        error: expect.stringContaining('download is already running'),
      });

      const renamed = await app.handle(
        jsonRequest('/environments/wsl-download-lock', 'PUT', {
          name: 'Renamed mid-download',
        } satisfies UpdateEnvironmentBody)
      );
      expect(renamed.status).toBe(200);
      expect((await renamed.json()) as Environment).toMatchObject({
        name: 'Renamed mid-download',
      });

      const removed = await app.handle(jsonRequest('/environments/wsl-download-lock', 'DELETE'));
      expect(removed.status).toBe(200);
      // Deleted, and the run that was streaming about it stopped with it.
      expect(sawSignal?.aborted).toBe(true);
      expect(await repository.find(TEST_USER.id, 'wsl-download-lock')).toBeNull();
      await manager.closeAll();
    } finally {
      if (originalVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = originalVersion;
    }
  });

  // The other half of #798: a real install still writes to that machine, so it
  // still holds the environment against an edit or a delete.
  it('keeps refusing an edit or a delete while a real install runs', async () => {
    const definition = provisionedFakeRuntime({
      runtimeVersion: '0.0.1-old',
      slot: 'wsl',
      platformId: 'linux-x64-musl',
    });
    let lifecycle: RuntimeLifecycleService | undefined;
    const { app, repository, manager } = createTestApp(
      {
        wsl: fakeConnector(definition),
      },
      undefined,
      {
        hasActiveInstall: (userId, id) => lifecycle?.hasActiveInstall(userId, id) ?? false,
        cancelActiveRun: (userId, id) => lifecycle?.cancelForEnvironment(userId, id) ?? false,
      },
      (runtimeManager) => {
        lifecycle = createRuntimeLifecycleService({
          manager: runtimeManager,
          provisioner: {
            // Still pushing bytes when the edit and the delete arrive.
            ensure: (_distro, options) =>
              new Promise((_resolve, reject) => {
                options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
                  once: true,
                });
              }),
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            removeSlotBytes: async () => undefined,
            // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
            slotBytes: async () => null,
          },
        });
        return lifecycle;
      }
    );
    await repository.create({
      id: 'wsl-install-lock',
      userId: TEST_USER.id,
      name: 'WSL install lock',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'wsl-install-lock');
    await manager.refreshManifest(TEST_USER.id, 'wsl-install-lock');

    const started = await app.handle(
      jsonRequest('/environments/wsl-install-lock/runtime/install', 'POST', { action: 'install' })
    );
    expect(started.status).toBe(200);
    const { runId } = (await started.json()) as { runId: string };

    const renamed = await app.handle(
      jsonRequest('/environments/wsl-install-lock', 'PUT', {
        name: 'Renamed mid-install',
      } satisfies UpdateEnvironmentBody)
    );
    expect(renamed.status).toBe(409);
    expect(await renamed.json()).toMatchObject({
      error: expect.stringContaining('runtime install in progress'),
    });

    const removed = await app.handle(jsonRequest('/environments/wsl-install-lock', 'DELETE'));
    expect(removed.status).toBe(409);
    expect(await repository.find(TEST_USER.id, 'wsl-install-lock')).not.toBeNull();

    await app.handle(
      jsonRequest(`/environments/wsl-install-lock/runtime/runs/${runId}/cancel`, 'POST')
    );
    await manager.closeAll();
  });

  it('reports the connected build implementation, and stays up when it cannot be read', async () => {
    const implementation = {
      schema: 1,
      fingerprint: '9'.repeat(64),
      features: {
        git: false,
        probing: false,
        mcp: false,
        library: false,
        checkpoints: true,
        fsRead: false,
        fsWrite: false,
        shell: false,
        update: false,
        externalAgents: false,
        terminal: false,
      },
    };
    const surface = { ...implementation, methods: ['runtime.discover', 'runtime.health'] };
    let discoverFails = false;
    const definition = new FakeRuntimeDefinition({
      runtimeVersion: 'discover-test',
      manifest: { ...TEST_RUNTIME_MANIFEST, implementation },
      consent: fixedConsent(RUNTIME_CONSENT_PRESETS.full, 'host'),
      handlers: {
        'runtime.discover': () => {
          if (discoverFails) throw new Error('runtime.discover is unavailable');
          return surface;
        },
      },
    });
    const { app, repository, manager } = createTestApp({
      http: async (_definition, onUnavailable) => {
        const connection = await connectFakeRuntime(definition, { hubVersion: 'dev' });
        return {
          client: new RuntimeClient(connection.hub, onUnavailable),
          close: () => connection.close(),
        };
      },
    });
    await repository.create({
      id: 'discovered-box',
      userId: TEST_USER.id,
      name: 'Discovered box',
      transportKind: 'http',
      config: { baseUrl: 'http://runtime.test' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'discovered-box');
    const read = async () => {
      const response = await app.handle(
        new Request('http://localhost/environments/discovered-box/runtime')
      );
      expect(response.status).toBe(200);
      const view = (await response.json()) as RuntimeLifecycleView;
      expect(Value.Check(RuntimeLifecycleViewSchema, view)).toBe(true);
      return view;
    };

    expect((await read()).implementation).toEqual(surface);

    manager.disconnect(TEST_USER.id, 'discovered-box');
    discoverFails = true;
    await manager.connect(TEST_USER.id, 'discovered-box', { force: true });
    expect((await read()).implementation).toBeUndefined();
    await manager.closeAll();
  });

  it('answers the runtime view without implementation when runtime.discover never answers', async () => {
    const definition = new FakeRuntimeDefinition({
      runtimeVersion: 'discover-hung',
      manifest: {
        ...TEST_RUNTIME_MANIFEST,
        implementation: {
          schema: 1,
          fingerprint: '8'.repeat(64),
          features: {
            git: false,
            probing: false,
            mcp: false,
            library: false,
            checkpoints: true,
            fsRead: false,
            fsWrite: false,
            shell: false,
            update: false,
            externalAgents: false,
            terminal: false,
          },
        },
      },
      consent: fixedConsent(RUNTIME_CONSENT_PRESETS.full, 'host'),
      handlers: { 'runtime.discover': () => new Promise<never>(() => undefined) },
    });
    const { app, repository, manager } = createTestApp(
      {
        http: async (_definition, onUnavailable) => {
          const connection = await connectFakeRuntime(definition, { hubVersion: 'dev' });
          return {
            client: new RuntimeClient(connection.hub, onUnavailable),
            close: () => connection.close(),
          };
        },
      },
      undefined,
      undefined,
      undefined,
      new RuntimeDiscoveryCache({ timeoutMs: 50 })
    );
    await repository.create({
      id: 'hung-discover-box',
      userId: TEST_USER.id,
      name: 'Hung discover box',
      transportKind: 'http',
      config: { baseUrl: 'http://runtime.test' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'hung-discover-box');

    const response = await app.handle(
      new Request('http://localhost/environments/hung-discover-box/runtime')
    );

    expect(response.status).toBe(200);
    expect(((await response.json()) as RuntimeLifecycleView).implementation).toBeUndefined();
    await manager.closeAll();
  });

  // Real runtime behaviour: what lands on the peer's disk, and the handoff to
  // the supervisor a slot runtime asks for. Served by the Rust binary from
  // inside a slot, dialled over the same Direct URL transport a LAN runtime
  // uses. No supervisor relaunches it here, so the run is cancelled once the
  // hub is waiting for the restart.
  it.skipIf(skipWithoutRustBinary(rustBinary, 'environment-entities'))(
    'hands a live update over its existing protocol connection to the supervisor',
    async () => {
      const peer = await serveProvisionedRustRuntime('http-live-update');
      const bytes = new TextEncoder().encode('verified-runtime-binary');
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      let loadedPlatformId: string | undefined;
      const { app, repository, manager } = createTestApp(
        { http: connectHttpRuntime },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            loadRuntimeAsset: (platformId) => {
              loadedPlatformId = platformId;
              return Promise.resolve({
                bytes,
                digest,
                fromArchive: false as const,
                cached: true,
                offlineCache: false,
              });
            },
          })
      );
      await repository.create({
        id: 'http-live-update',
        userId: TEST_USER.id,
        name: 'LAN runtime',
        transportKind: 'http',
        config: { baseUrl: peer.baseUrl },
        enabled: true,
      });
      await connectUntilListening(() => manager.connect(TEST_USER.id, 'http-live-update'));
      await manager.refreshManifest(TEST_USER.id, 'http-live-update');

      const viewResponse = await app.handle(
        new Request('http://localhost/environments/http-live-update/runtime')
      );
      const view = (await viewResponse.json()) as RuntimeLifecycleView;
      expect(view.actions).toEqual(['upgrade']);
      const reportedPlatformId = view.health?.platformId;
      expect(reportedPlatformId).toBeDefined();

      const started = await app.handle(
        jsonRequest('/environments/http-live-update/runtime/install', 'POST', { action: 'upgrade' })
      );
      expect(started.status).toBe(200);
      const { runId } = (await started.json()) as { runId: string };
      const log = await app.handle(
        new Request(`http://localhost/environments/http-live-update/runtime/runs/${runId}/log`)
      );
      const reader = (log.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let body = '';
      while (!body.includes('waiting for the supervised restart')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        body += decoder.decode(chunk.value, { stream: true });
      }
      expect(body).toContain('waiting for the supervised restart');
      expect(await peer.exited).toBe(RUNTIME_UPDATE_EXIT_CODE);
      // The exact identity the peer reported, not one the hub derived.
      expect(loadedPlatformId).toBe(reportedPlatformId);
      expect(await publishedAt(peer.publishedBinaryPath(getVersion()))).toBe(
        'verified-runtime-binary'
      );

      const cancelled = await app.handle(
        jsonRequest(`/environments/http-live-update/runtime/runs/${runId}/cancel`, 'POST')
      );
      expect(cancelled.status).toBe(200);
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        body += decoder.decode(chunk.value, { stream: true });
      }
      expect(body).toContain('"status":"cancelled"');
      await manager.closeAll();
    },
    60_000
  );

  // An open session refuses every ordinary call until it expires, and there is
  // deliberately no fourth protocol method to abandon one. Dropping the
  // connection is the whole cleanup path, so a transfer that dies before the
  // peer answered has to take it. Hub behaviour: the fake peer holds the first
  // chunk open so the cancel lands mid-transfer every time.
  it('drops the connection when a live update dies mid-transfer', async () => {
    const bytes = new TextEncoder().encode('a'.repeat(96 * 1024));
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    let releaseWrite: (() => void) | undefined;
    const writeBlocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let firstWrite: (() => void) | undefined;
    const reachedTransfer = new Promise<void>((resolve) => {
      firstWrite = resolve;
    });
    let stalled = false;
    let runtimeClosed = false;
    let loadedPlatformId: string | undefined;

    const update = fakeUpdateHandlers({
      restart: 'manual',
      beforeChunk: async () => {
        if (stalled) return;
        stalled = true;
        firstWrite?.();
        await writeBlocked;
      },
    });
    const definition = provisionedFakeRuntime({
      runtimeVersion: '0.0.1-old',
      slot: 'host',
      // Not this machine's identity, so a hub that derived one instead of
      // loading the peer's would be caught.
      platformId: 'linux-x64-musl',
      update: update.handlers,
    });
    const { app, repository, manager } = createTestApp(
      {
        http: fakeConnector(definition, (connection) =>
          connection.runtime.onClose(() => {
            runtimeClosed = true;
          })
        ),
      },
      undefined,
      undefined,
      (runtimeManager) =>
        createRuntimeLifecycleService({
          manager: runtimeManager,
          loadRuntimeAsset: (platformId) => {
            loadedPlatformId = platformId;
            return Promise.resolve({
              bytes,
              digest,
              fromArchive: false as const,
              cached: true,
              offlineCache: false,
            });
          },
        })
    );
    await repository.create({
      id: 'http-stalled-update',
      userId: TEST_USER.id,
      name: 'Stalled runtime update',
      transportKind: 'http',
      config: { baseUrl: 'http://runtime.test' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'http-stalled-update');
    await manager.refreshManifest(TEST_USER.id, 'http-stalled-update');

    const started = await app.handle(
      jsonRequest('/environments/http-stalled-update/runtime/install', 'POST', {
        action: 'upgrade',
      })
    );
    const { runId } = (await started.json()) as { runId: string };
    const log = await app.handle(
      new Request(`http://localhost/environments/http-stalled-update/runtime/runs/${runId}/log`)
    );
    const logBody = log.text();
    await reachedTransfer;

    const cancelled = await app.handle(
      jsonRequest(`/environments/http-stalled-update/runtime/runs/${runId}/cancel`, 'POST')
    );
    expect(cancelled.status).toBe(200);
    releaseWrite?.();
    expect(await logBody).toContain('"status":"cancelled"');

    // `cancel` closes the run stream up front and lets the transfer unwind on
    // its own, so the release lands after the log has already said cancelled.
    for (
      let attempt = 0;
      attempt < 50 && manager.getStatus(TEST_USER.id, 'http-stalled-update').state === 'connected';
      attempt += 1
    ) {
      await Bun.sleep(20);
    }
    expect(manager.getStatus(TEST_USER.id, 'http-stalled-update').state).toBe('disconnected');
    // The peer saw the session end — the close that makes a runtime discard its
    // staged file — and was never asked to publish anything.
    expect(runtimeClosed).toBe(true);
    expect(update.record).toEqual({ begun: 1, committed: 0 });
    // The asset loaded is the exact identity the peer reported.
    expect(loadedPlatformId).toBe('linux-x64-musl');
    await manager.closeAll();
  });

  // The hub cannot dial a paired machine, so no attempt of its own would replace
  // the "updating" status of one that never comes back.
  it('stops saying "updating" when the wait for a paired machine ends', async () => {
    const bytes = new TextEncoder().encode('runtime-binary');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const environmentId = 'paired-never-returns';
    let leave = () => {};
    const update = fakeUpdateHandlers({ restart: 'scheduled', onRestart: () => leave() });
    const { app, repository, manager } = createTestApp({}, undefined, undefined, (runtimeManager) =>
      createRuntimeLifecycleService({
        manager: runtimeManager,
        loadRuntimeAsset: () =>
          Promise.resolve({
            bytes,
            digest,
            fromArchive: false as const,
            cached: true,
            offlineCache: false,
          }),
      })
    );
    await repository.create({
      id: environmentId,
      userId: TEST_USER.id,
      name: 'Paired machine',
      transportKind: 'websocket',
      config: {},
      enabled: true,
    });
    await manager.adopt(TEST_USER.id, environmentId, async (onUnavailable) => {
      const peer = await connectFakeRuntime(
        provisionedFakeRuntime({ runtimeVersion: '0.0.1-old', update: update.handlers }),
        { hubVersion: 'dev' }
      );
      leave = () => {
        void peer.close();
        onUnavailable();
      };
      return {
        client: new RuntimeClient(peer.hub, onUnavailable),
        close: () => peer.close(),
      };
    });
    await manager.refreshManifest(TEST_USER.id, environmentId);

    const started = await app.handle(
      jsonRequest(`/environments/${environmentId}/runtime/install`, 'POST', { action: 'upgrade' })
    );
    expect(started.status).toBe(200);
    const { runId } = (await started.json()) as { runId: string };
    const label = () => manager.getStatus(TEST_USER.id, environmentId).updating;
    const waitForLabel = async (expected: true | undefined) => {
      for (let attempt = 0; attempt < 100 && label() !== expected; attempt += 1)
        await Bun.sleep(20);
      expect(label()).toBe(expected);
    };
    while (manager.getStatus(TEST_USER.id, environmentId).state !== 'disconnected') {
      await Bun.sleep(20);
    }
    expect(label()).toBe(true);

    const cancelled = await app.handle(
      jsonRequest(`/environments/${environmentId}/runtime/runs/${runId}/cancel`, 'POST')
    );
    expect(cancelled.status).toBe(200);
    await waitForLabel(undefined);
    await manager.closeAll();
  });

  // A `DENIED` is the runtime's guard refusing before any handler runs, so a
  // withdrawal that lands mid-transfer leaves the staged session in place. The
  // hub must not keep claiming a handoff for a commit that was refused, and
  // must drop the connection so the runtime discards what it staged. The error
  // reaches the lifecycle already translated by the real `RuntimeClient`, as a
  // consent or a policy error, never as a `RemoteError`.
  const guardRefusals = [
    [
      'commit',
      'consent',
      new RemoteError('DENIED', '"runtime.update.commit" is refused', {
        kind: 'consent_denied',
        method: 'runtime.update.commit',
        missing: ['update'],
        slot: 'host',
        capability: 'update',
      }),
    ],
    [
      'commit',
      'policy',
      new RemoteError('DENIED', 'update refused by policy', { kind: 'update_policy' }),
    ],
    [
      'chunk',
      'consent',
      new RemoteError('DENIED', '"runtime.update.chunk" is refused', {
        kind: 'consent_denied',
        method: 'runtime.update.chunk',
        missing: ['update'],
        slot: 'host',
        capability: 'update',
      }),
    ],
  ] as const;
  for (const [step, reason, refusal] of guardRefusals) {
    it(`drops the connection and clears the handoff when a live update ${step} is denied for ${reason}`, async () => {
      const bytes = new TextEncoder().encode('runtime-binary');
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      let runtimeClosed = false;
      const update = fakeUpdateHandlers({
        restart: 'scheduled',
        refuse: { step, error: refusal },
      });
      const definition = provisionedFakeRuntime({
        runtimeVersion: '0.0.1-old',
        slot: 'host',
        update: update.handlers,
      });
      const { app, repository, manager } = createTestApp(
        {
          http: fakeConnector(definition, (connection) =>
            connection.runtime.onClose(() => {
              runtimeClosed = true;
            })
          ),
        },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            loadRuntimeAsset: () =>
              Promise.resolve({
                bytes,
                digest,
                fromArchive: false as const,
                cached: true,
                offlineCache: false,
              }),
          })
      );
      await repository.create({
        id: 'http-denied-update',
        userId: TEST_USER.id,
        name: 'Denied runtime update',
        transportKind: 'http',
        config: { baseUrl: 'http://runtime.test' },
        enabled: true,
      });
      await manager.connect(TEST_USER.id, 'http-denied-update');
      await manager.refreshManifest(TEST_USER.id, 'http-denied-update');

      const started = await app.handle(
        jsonRequest('/environments/http-denied-update/runtime/install', 'POST', {
          action: 'upgrade',
        })
      );
      expect(started.status).toBe(200);
      const { runId } = (await started.json()) as { runId: string };
      const log = await app.handle(
        new Request(`http://localhost/environments/http-denied-update/runtime/runs/${runId}/log`)
      );
      expect(await log.text()).toContain('"status":"failed"');

      // The release lands after the log has said failed, so poll for it.
      for (
        let attempt = 0;
        attempt < 50 && manager.getStatus(TEST_USER.id, 'http-denied-update').state === 'connected';
        attempt += 1
      ) {
        await Bun.sleep(20);
      }
      const status = manager.getStatus(TEST_USER.id, 'http-denied-update');
      expect({ state: status.state, updating: status.updating, runtimeClosed }).toEqual({
        state: 'disconnected',
        updating: undefined,
        runtimeClosed: true,
      });
      expect(update.record.committed).toBe(0);
      await manager.closeAll();
    });
  }

  // A runtime that answered is a runtime that is still serving. Dropping it
  // would turn a refused upgrade into an outage, and leaving `updating` behind
  // would let the card claim a handoff that is never coming. Real runtime
  // behaviour: the Rust binary checks the digest and refuses the commit.
  it.skipIf(skipWithoutRustBinary(rustBinary, 'environment-entities'))(
    'keeps the connection and the old binary when a live update is refused',
    async () => {
      const peer = await serveProvisionedRustRuntime('http-refused-update');
      const bytes = new TextEncoder().encode('tampered-runtime-binary');
      const wrongDigest = `sha256:${'0'.repeat(64)}`;
      const { app, repository, manager } = createTestApp(
        { http: connectHttpRuntime },
        undefined,
        undefined,
        (runtimeManager) =>
          createRuntimeLifecycleService({
            manager: runtimeManager,
            loadRuntimeAsset: () =>
              Promise.resolve({
                bytes,
                digest: wrongDigest,
                fromArchive: false as const,
                cached: true,
                offlineCache: false,
              }),
          })
      );
      await repository.create({
        id: 'http-refused-update',
        userId: TEST_USER.id,
        name: 'LAN runtime',
        transportKind: 'http',
        config: { baseUrl: peer.baseUrl },
        enabled: true,
      });
      await connectUntilListening(() => manager.connect(TEST_USER.id, 'http-refused-update'));
      await manager.refreshManifest(TEST_USER.id, 'http-refused-update');

      let body = '';
      const logged = await new DiagnosticWarnCapture().during(async () => {
        const started = await app.handle(
          jsonRequest('/environments/http-refused-update/runtime/install', 'POST', {
            action: 'upgrade',
          })
        );
        expect(started.status).toBe(200);
        const { runId } = (await started.json()) as { runId: string };
        const log = await app.handle(
          new Request(`http://localhost/environments/http-refused-update/runtime/runs/${runId}/log`)
        );
        body = await log.text();
      });

      expect(body).toContain('"status":"failed"');
      // The runtime's own refusal text is not trusted onto the stream: the stream
      // names the code, and the hub log keeps the digest mismatch the runtime reported.
      expect(body).toContain(
        'The runtime reported an error (RUNTIME_UPDATE_REFUSED). Details are in the hub log.'
      );
      expect(
        body.includes('digest mismatch'),
        `(refused update): expected a stream without the runtime's text | received: ${body}`
      ).toBe(false);
      expectHubLogEntry(logged, 'run_failed', {
        fields: {
          environmentId: 'http-refused-update',
          reason: 'runtime-error',
          code: 'RUNTIME_UPDATE_REFUSED',
        },
        fragment: 'digest mismatch',
      });
      // Nothing published: `current` never existed on this slot, so a swap would
      // have created it.
      expect(await publishedAt(peer.publishedBinaryPath(getVersion()))).toBe('absent');
      const status = manager.getStatus(TEST_USER.id, 'http-refused-update');
      expect(status.state).toBe('connected');
      expect(status.updating).toBeUndefined();

      // The refusal ended the session too, so the runtime still answers.
      const client = await manager.getClient(TEST_USER.id, 'http-refused-update');
      await expect(client.health()).resolves.toMatchObject({
        runtimeVersion: peer.runtimeVersion,
      });
      await manager.closeAll();
    },
    60_000
  );

  it('reconnects a supervised runtime and verifies the new handshake version', async () => {
    const bytes = new TextEncoder().encode('supervised-runtime-binary');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const targetVersion = getVersion();
    let connectionCount = 0;
    let activeConnection: { close(): void } | undefined;

    const { app, repository, manager } = createTestApp(
      {
        http: async (_definition, onUnavailable) => {
          connectionCount += 1;
          const firstConnection = connectionCount === 1;
          const definition = provisionedFakeRuntime({
            runtimeVersion: firstConnection ? '0.0.1-old' : targetVersion,
            ...(firstConnection
              ? {
                  update: fakeUpdateHandlers({
                    restart: 'scheduled',
                    // A supervised peer exits after its commit answer has left.
                    onRestart: () => {
                      activeConnection?.close();
                      onUnavailable();
                    },
                  }).handlers,
                }
              : {}),
          });
          const connection = await connectFakeRuntime(definition, { hubVersion: 'dev' });
          activeConnection = connection;
          return {
            client: new RuntimeClient(connection.hub, onUnavailable),
            close: () => connection.close(),
          };
        },
      },
      undefined,
      undefined,
      (runtimeManager) =>
        createRuntimeLifecycleService({
          manager: runtimeManager,
          loadRuntimeAsset: () =>
            Promise.resolve({
              bytes,
              digest,
              fromArchive: false as const,
              cached: true,
              offlineCache: false,
            }),
        })
    );
    await repository.create({
      id: 'http-supervised-update',
      userId: TEST_USER.id,
      name: 'Supervised runtime',
      transportKind: 'http',
      config: { baseUrl: 'http://runtime.test' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'http-supervised-update');
    await manager.refreshManifest(TEST_USER.id, 'http-supervised-update');

    const started = await app.handle(
      jsonRequest('/environments/http-supervised-update/runtime/install', 'POST', {
        action: 'upgrade',
      })
    );
    const { runId } = (await started.json()) as { runId: string };
    const log = await app.handle(
      new Request(`http://localhost/environments/http-supervised-update/runtime/runs/${runId}/log`)
    );
    const body = await log.text();

    expect(body).toContain(`Runtime reconnected on ${targetVersion}; version drift cleared.`);
    expect(body).toContain('"status":"succeeded"');
    expect(connectionCount).toBe(2);
    expect(manager.getStatus(TEST_USER.id, 'http-supervised-update')).toMatchObject({
      state: 'connected',
      runtimeVersion: targetVersion,
      runtimeVersionDrift: false,
    });
    await manager.closeAll();
  });

  // Regression: the hub-dialled transports got one reconnect attempt, fired the
  // moment the peer dropped. A supervised peer is still inside its restart
  // interval then — on Windows that interval is Task Scheduler's one-minute
  // floor, so it is every time — and the single refusal failed a run whose
  // `current` already pointed at the new bytes.
  it('keeps dialling a supervised runtime that is still inside its restart interval', async () => {
    const bytes = new TextEncoder().encode('restart-interval-runtime-binary');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const targetVersion = getVersion();
    let connectionCount = 0;
    let activeConnection: { close(): void } | undefined;

    const { app, repository, manager } = createTestApp(
      {
        http: async (_definition, onUnavailable) => {
          connectionCount += 1;
          // Attempt 2 is the hub reaching out while the supervisor is still
          // sitting out its interval: the port is not listening yet.
          if (connectionCount === 2) {
            throw new Error('connect ECONNREFUSED runtime.test:443');
          }
          const firstConnection = connectionCount === 1;
          const definition = provisionedFakeRuntime({
            runtimeVersion: firstConnection ? '0.0.1-old' : targetVersion,
            ...(firstConnection
              ? {
                  update: fakeUpdateHandlers({
                    restart: 'scheduled',
                    // A supervised peer exits after its commit answer has left.
                    onRestart: () => {
                      activeConnection?.close();
                      onUnavailable();
                    },
                  }).handlers,
                }
              : {}),
          });
          const connection = await connectFakeRuntime(definition, { hubVersion: 'dev' });
          activeConnection = connection;
          return {
            client: new RuntimeClient(connection.hub, onUnavailable),
            close: () => connection.close(),
          };
        },
      },
      undefined,
      undefined,
      (runtimeManager) =>
        createRuntimeLifecycleService({
          manager: runtimeManager,
          loadRuntimeAsset: () =>
            Promise.resolve({
              bytes,
              digest,
              fromArchive: false as const,
              cached: true,
              offlineCache: false,
            }),
        })
    );
    await repository.create({
      id: 'http-restart-interval',
      userId: TEST_USER.id,
      name: 'Interval runtime',
      transportKind: 'http',
      config: { baseUrl: 'http://runtime.test' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'http-restart-interval');
    await manager.refreshManifest(TEST_USER.id, 'http-restart-interval');

    const started = await app.handle(
      jsonRequest('/environments/http-restart-interval/runtime/install', 'POST', {
        action: 'upgrade',
      })
    );
    const { runId } = (await started.json()) as { runId: string };
    const log = await app.handle(
      new Request(`http://localhost/environments/http-restart-interval/runtime/runs/${runId}/log`)
    );
    const body = await log.text();

    expect(body).toContain(`Runtime reconnected on ${targetVersion}; version drift cleared.`);
    expect(body).toContain('"status":"succeeded"');
    // One refused dial, then the one that found the restarted peer.
    expect(connectionCount).toBe(3);
    expect(manager.getStatus(TEST_USER.id, 'http-restart-interval')).toMatchObject({
      state: 'connected',
      runtimeVersion: targetVersion,
    });
    await manager.closeAll();
  });

  it('cancels restart waiting without disconnecting a replacement client', async () => {
    const bytes = new TextEncoder().encode('cancelled-update-runtime');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const targetVersion = getVersion();
    let replacement = false;
    let restartRequested: (() => void) | undefined;
    const restartRequest = new Promise<void>((resolve) => {
      restartRequested = resolve;
    });

    const { app, repository, manager } = createTestApp(
      {
        http: async (_definition, onUnavailable) => {
          const definition = provisionedFakeRuntime({
            runtimeVersion: replacement ? targetVersion : '0.0.1-old',
            ...(!replacement
              ? {
                  update: fakeUpdateHandlers({
                    restart: 'scheduled',
                    onRestart: () => restartRequested?.(),
                  }).handlers,
                }
              : {}),
          });
          const connection = await connectFakeRuntime(definition, { hubVersion: 'dev' });
          return {
            client: new RuntimeClient(connection.hub, onUnavailable),
            close: () => connection.close(),
          };
        },
      },
      undefined,
      undefined,
      (runtimeManager) =>
        createRuntimeLifecycleService({
          manager: runtimeManager,
          loadRuntimeAsset: () =>
            Promise.resolve({
              bytes,
              digest,
              fromArchive: false as const,
              cached: true,
              offlineCache: false,
            }),
        })
    );
    await repository.create({
      id: 'http-cancelled-update',
      userId: TEST_USER.id,
      name: 'Cancelled runtime update',
      transportKind: 'http',
      config: { baseUrl: 'http://runtime.test' },
      enabled: true,
    });
    await manager.connect(TEST_USER.id, 'http-cancelled-update');
    await manager.refreshManifest(TEST_USER.id, 'http-cancelled-update');

    const started = await app.handle(
      jsonRequest('/environments/http-cancelled-update/runtime/install', 'POST', {
        action: 'upgrade',
      })
    );
    const { runId } = (await started.json()) as { runId: string };
    const log = await app.handle(
      new Request(`http://localhost/environments/http-cancelled-update/runtime/runs/${runId}/log`)
    );
    const logBody = log.text();
    await restartRequest;

    manager.disconnect(TEST_USER.id, 'http-cancelled-update');
    replacement = true;
    const replacementClient = await manager.connect(TEST_USER.id, 'http-cancelled-update', {
      force: true,
    });
    const originalDisconnectIfCurrent = manager.disconnectIfCurrent.bind(manager);
    let staleDisconnectAttempts = 0;
    manager.disconnectIfCurrent = (...args) => {
      staleDisconnectAttempts += 1;
      return originalDisconnectIfCurrent(...args);
    };

    const cancelled = await app.handle(
      jsonRequest(`/environments/http-cancelled-update/runtime/runs/${runId}/cancel`, 'POST')
    );
    expect(cancelled.status).toBe(200);
    expect(await logBody).toContain('"status":"cancelled"');

    // The commit already landed and the runtime is restarting onto it, so there
    // is no staged session left to free: cancelling here must not reach for the
    // connection at all, least of all the replacement that took its place.
    expect(staleDisconnectAttempts).toBe(0);
    expect(manager.getStatus(TEST_USER.id, 'http-cancelled-update').state).toBe('connected');
    expect(await manager.getClient(TEST_USER.id, 'http-cancelled-update')).toBe(replacementClient);
    await manager.closeAll();
  });

  it('cancels an in-flight runtime install via the cancel route', async () => {
    let releaseEnsure: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    const { app, repository, lifecycle } = (() => {
      const lifecycle = createRuntimeLifecycleService({
        provisioner: {
          ensure: async (_distro, options) => {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => reject(new Error('cancelled'));
              options?.signal?.addEventListener('abort', onAbort, { once: true });
              void blocked.then(() => {
                options?.signal?.removeEventListener('abort', onAbort);
                resolve();
              });
            });
          },
          // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
          removeSlotBytes: async () => undefined,
          // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
          slotBytes: async () => null,
        },
      });
      const created = createTestApp({}, lifecycle);
      return { ...created, lifecycle };
    })();
    await repository.create({
      id: 'wsl-cancel',
      userId: TEST_USER.id,
      name: 'WSL cancel',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });

    const started = await app.handle(
      jsonRequest('/environments/wsl-cancel/runtime/install', 'POST', { action: 'install' })
    );
    expect(started.status).toBe(200);
    const { runId } = (await started.json()) as { runId: string };

    const cancelled = await app.handle(
      jsonRequest(`/environments/wsl-cancel/runtime/runs/${runId}/cancel`, 'POST')
    );
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ runId, cancellationRequested: true });
    expect(lifecycle.hasActiveInstall(TEST_USER.id, 'wsl-cancel')).toBe(false);
    releaseEnsure?.();
  });

  it('refuses card install for Local and stdio', async () => {
    const { app, repository } = createTestApp();
    await repository.create({
      id: 'stdio-box',
      userId: TEST_USER.id,
      name: 'Stdio',
      transportKind: 'stdio',
      config: {},
      enabled: true,
    });

    const local = await app.handle(
      jsonRequest('/environments/local/runtime/install', 'POST', { action: 'install' })
    );
    expect(local.status).toBe(409);

    const stdio = await app.handle(
      jsonRequest('/environments/stdio-box/runtime/install', 'POST', { action: 'install' })
    );
    expect(stdio.status).toBe(409);
  });

  it('removes runtime bytes only when asked, and never for a 404', async () => {
    const removed: string[] = [];
    const { app, repository } = createTestApp({}, undefined, {
      removeRuntimeBytes: (record) => {
        removed.push(record.id);
        return Promise.resolve();
      },
    });
    for (const id of ['wsl-keep', 'wsl-wipe']) {
      await repository.create({
        id,
        userId: TEST_USER.id,
        name: id,
        transportKind: 'wsl',
        config: { distro: 'Ubuntu' },
        enabled: true,
      });
    }

    const kept = await app.handle(jsonRequest('/environments/wsl-keep', 'DELETE'));
    expect(kept.status).toBe(200);
    expect(removed).toEqual([]);

    const wiped = await app.handle(
      jsonRequest('/environments/wsl-wipe?removeRuntime=true', 'DELETE')
    );
    expect(wiped.status).toBe(200);
    expect(removed).toEqual(['wsl-wipe']);

    const missing = await app.handle(
      jsonRequest('/environments/missing-env?removeRuntime=true', 'DELETE')
    );
    expect(missing.status).toBe(404);
    expect(removed).toEqual(['wsl-wipe']);
  });

  it.each([
    [
      'wsl',
      { distro: 'Ubuntu' },
      { distro: 'ubuntu' },
      { allowed: false, reason: 'shared', environments: ['Second'], otherAccounts: false },
    ],
    [
      'ssh',
      { host: 'box.test', user: 'deploy' },
      { host: 'box.test' },
      { allowed: false, reason: 'shared', environments: ['Second'], otherAccounts: false },
    ],
    [
      'ssh',
      { host: 'box.test', remoteRuntimePath: '/opt/runtime' },
      { host: 'other.test' },
      { allowed: false, reason: 'custom-path', runtimePath: '/opt/runtime' },
    ],
  ] as const)(
    'keeps a %s runtime that %p does not own alone',
    async (transportKind, config, secondConfig, runtimeRemoval) => {
      const removed: string[] = [];
      const { app, repository, manager } = createTestApp({}, undefined, {
        removeRuntimeBytes: (record) => {
          removed.push(record.id);
          return Promise.resolve();
        },
      });
      const create = (id: string, name: string, own: typeof config | typeof secondConfig) =>
        repository.create({
          id,
          userId: TEST_USER.id,
          name,
          transportKind,
          config: own,
          enabled: true,
        });
      await create('first', 'First', config);
      await create('second', 'Second', secondConfig);
      const disconnect = spyOn(manager, 'disconnect');

      const view = await app.handle(jsonRequest('/environments/first/runtime', 'GET'));
      const refused = await app.handle(
        jsonRequest('/environments/first?removeRuntime=true', 'DELETE')
      );

      expect({ status: refused.status, removed }).toEqual({ status: 409, removed: [] });
      expect(await refused.json()).toMatchObject({ details: { reason: 'runtime-not-removable' } });
      expect(disconnect).not.toHaveBeenCalled();
      expect(await view.json()).toMatchObject({ runtimeRemoval });

      // Without the runtime it goes, and then the runtime is the other one's alone.
      expect((await app.handle(jsonRequest('/environments/first', 'DELETE'))).status).toBe(200);
      const last = await app.handle(
        jsonRequest('/environments/second?removeRuntime=true', 'DELETE')
      );
      expect({ status: last.status, removed }).toEqual({ status: 200, removed: ['second'] });
    }
  );

  it('surfaces a failed byte removal as 503 and keeps the environment', async () => {
    const { app, repository } = createTestApp({}, undefined, {
      removeRuntimeBytes: () => Promise.reject(new Error('distribution is not running')),
    });
    await repository.create({
      id: 'wsl-fail',
      userId: TEST_USER.id,
      name: 'WSL fail',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });

    const response = await app.handle(
      jsonRequest('/environments/wsl-fail?removeRuntime=true', 'DELETE')
    );

    expect(response.status).toBe(503);
    // Cleanup runs before the DB delete precisely so this stays retriable.
    expect(await repository.find(TEST_USER.id, 'wsl-fail')).not.toBeNull();
  });

  // Regression: the reference preflight used to run *after* `manager.disconnect`,
  // so a delete that was going to be refused tore down a live runtime on its way
  // to the 409.
  it('leaves a referenced environment connected when the delete is refused', async () => {
    const removed: string[] = [];
    const { app, repository, manager } = createTestApp({}, undefined, {
      removeRuntimeBytes: (record) => {
        removed.push(record.id);
        return Promise.resolve();
      },
    });
    await repository.create({
      id: 'wsl-referenced',
      userId: TEST_USER.id,
      name: 'WSL referenced',
      transportKind: 'wsl',
      config: { distro: 'Ubuntu' },
      enabled: true,
    });
    await insertTestUser(TEST_USER);
    await insertTestChat(TEST_USER.id, {
      id: 'chat-holding-env',
      title: 'holds the environment',
      environmentId: 'wsl-referenced',
    });

    let disconnected = false;
    const realDisconnect = manager.disconnect.bind(manager);
    manager.disconnect = (userId: string, id: string) => {
      disconnected = true;
      return realDisconnect(userId, id);
    };

    const response = await app.handle(
      jsonRequest('/environments/wsl-referenced?removeRuntime=true', 'DELETE')
    );

    expect(response.status).toBe(409);
    expect(disconnected).toBe(false);
    expect(removed).toEqual([]);
    expect(await repository.find(TEST_USER.id, 'wsl-referenced')).not.toBeNull();
  });
});
