import { Database as SQLiteDatabase } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fixtureHomeEnv } from '../../../../../scripts/lib/temp-home';
import { acquireCaptureLock } from '../../../src/backup/capture-lock';
import {
  createManagedProcessFixture,
  type ManagedProcessFixture,
} from '../../support/fixtures/managed-process';
import { SseRecorder } from '../../support/harness/sse-recorder';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

/**
 * Boots the real server via the hidden `__serve` command in an isolated HOME so
 * the state file and logs land in a temp ~/.mango. Proves the full lifecycle:
 * listen → health 200 → state file written → SIGTERM → clean removal.
 */

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
const START_TIMEOUT_MS = 15_000;
/**
 * How long a test waits for the Hub to exit, whether it is booting into a refusal or shutting
 * down. Exit is the event the test waits on, so this only bounds a Hub that never exits. A
 * cold boot takes about 0.5 s on an idle host and 6 s measured with four cores shared with
 * 40 busy loops (the fixture's 5 s default failed there). The hub ends a stop itself after 15 s
 * and says so, so this outlasts that. It stays under TEST_TIMEOUT_MS so the named failure is the
 * one reported.
 */
const EXIT_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 45_000;
const VALID_AUTH_SECRET = 'test-secret-at-least-32-characters-long';

/**
 * Environment for the spawned server. It boots the real production server, so
 * NODE_ENV is forced to 'production': inheriting the parent's NODE_ENV=test
 * would trip the in-memory config safety net in src/lib/config.ts and ignore
 * the explicit API_PORT / DATABASE_PATH below.
 */
function serverEnv(
  home: string,
  port: number,
  ambient: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  return {
    ...(ambient as Record<string, string>),
    NODE_ENV: 'production',
    ...fixtureHomeEnv(home),
    API_PORT: String(port),
    API_HOST: '127.0.0.1',
    MANGOSTUDIO_DEFAULT_API_HOST: '',
    DATABASE_PATH: ':memory:',
    MANGOSTUDIO_DIAGNOSTIC_LOGS: '0',
    // The child loads no preload: without this its secrets go to the OS keychain.
    MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR: join(home, 'secret-store'),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function probeHealthOnce(host: string, port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Wait for the single-instance state file to appear. Health is reachable the
 * instant the server listens, but persistState writes the file a beat later, so
 * polling here avoids a read race after waitForHealth.
 */
async function waitForState(pidFile: string, timeoutMs = START_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(pidFile)) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`server state file was not created at ${pidFile} within ${timeoutMs}ms`);
}

describe('startServer via __serve', () => {
  it.skipIf(process.platform === 'win32')(
    'uses the held physical lock before creating a database through a parent alias',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-first-db-alias-' });
      const lexicalParent = join(running.tempDir, 'lexical');
      const physicalParent = join(running.tempDir, 'physical');
      const database = join(physicalParent, 'database.sqlite');
      const alias = `${lexicalParent}/link/../database.sqlite`;
      await mkdir(lexicalParent);
      await mkdir(join(physicalParent, 'child'), { recursive: true });
      await symlink(join(physicalParent, 'child'), join(lexicalParent, 'link'), 'dir');
      const release = await acquireCaptureLock(database);
      try {
        const child = running.spawn({
          cmd: ['bun', ENTRY, '__serve', String(running.port)],
          env: {
            ...serverEnv(running.tempDir, running.port),
            DATABASE_PATH: alias,
            BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
          },
        });
        await running.waitUntilReady(
          async () => child.exitCode !== null || (await probeHealthOnce('127.0.0.1', running.port)),
          {
            label: 'Hub exit or successful listen for aliased database',
            timeoutMs: START_TIMEOUT_MS,
          }
        );
        expect(child.exitCode).toBe(1);
        await running.waitForExit(EXIT_TIMEOUT_MS);
        expect(running.diagnostics()).toContain('capture lock cannot be acquired');
        expect(existsSync(database)).toBe(false);
        expect(existsSync(join(lexicalParent, 'database.sqlite'))).toBe(false);
      } finally {
        await release();
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'holds persisted data ownership until the Hub exits',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-data-ownership-' });
      const database = join(running.tempDir, 'database.sqlite');
      try {
        running.spawn((port) => ({
          cmd: ['bun', ENTRY, '__serve', String(port)],
          env: {
            ...serverEnv(running.tempDir, port),
            DATABASE_PATH: database,
            BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
          },
        }));
        await running.waitUntilReady(() => probeHealthOnce('127.0.0.1', running.port), {
          label: 'persisted Hub health',
          timeoutMs: START_TIMEOUT_MS,
        });
        await expect(acquireCaptureLock(database)).rejects.toThrow('already in use');
        await running.stop(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM', EXIT_TIMEOUT_MS);
        const release = await acquireCaptureLock(database);
        await release();
      } finally {
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  // The temp file of the state file is named after the pid, which `exec` keeps.
  it.skipIf(process.platform !== 'linux')(
    'ends with one message, and no temp file, when the disk is full for its state file',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-full-disk-' });
      const runDir = join(running.tempDir, '.mango', 'run');
      try {
        const child = running.spawn((port) => ({
          cmd: [
            'bash',
            '-c',
            'mkdir -p "$HOME/.mango/run" && ln -s /dev/full "$HOME/.mango/run/server.json.$$.tmp" && exec "$0" "$@"',
            'bun',
            ENTRY,
            '__serve',
            String(port),
          ],
          env: { ...serverEnv(running.tempDir, port), BETTER_AUTH_SECRET: VALID_AUTH_SECRET },
        }));
        await running.waitForExit(EXIT_TIMEOUT_MS);

        expect(child.exitCode).toBe(1);
        expect(running.diagnostics()).toContain(
          `[serve] Cannot start: The disk is full, so MangoStudio could not write ${join(runDir, 'server.json')}.`
        );
        expect(running.diagnostics()).not.toContain('ENOSPC');
        expect(await readdir(runDir)).toEqual([]);
      } finally {
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  /** Boots a Hub on `<tempDir>/.mango` and returns the modes of `paths` below it while it runs. */
  async function modesWhileServing(
    running: ManagedProcessFixture,
    paths: readonly string[]
  ): Promise<Record<string, string>> {
    const home = join(running.tempDir, '.mango');
    running.spawn((port) => ({
      cmd: ['bun', ENTRY, '__serve', String(port)],
      env: {
        ...serverEnv(running.tempDir, port),
        DATABASE_PATH: join(home, 'database.sqlite'),
        BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
      },
    }));
    await running.waitUntilReady(() => probeHealthOnce('127.0.0.1', running.port), {
      label: 'health of the Hub with a private home',
      timeoutMs: START_TIMEOUT_MS,
    });
    await waitForState(join(home, 'run', 'server.json'));
    return Object.fromEntries(
      paths.map((path) => [path, (statSync(join(home, path)).mode & 0o7777).toString(8)])
    );
  }

  it.skipIf(process.platform === 'win32')(
    'makes a new home for its owner only',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-private-home-' });
      try {
        expect(
          await modesWhileServing(running, [
            '.',
            'logs',
            'database.sqlite',
            'database.sqlite-wal',
            'database.sqlite-shm',
          ])
        ).toEqual({
          '.': '700',
          logs: '700',
          'database.sqlite': '600',
          'database.sqlite-wal': '600',
          'database.sqlite-shm': '600',
        });
      } finally {
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'takes the access of other accounts to an existing home, and leaves the group its own',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-open-home-' });
      const home = join(running.tempDir, '.mango');
      try {
        // What an older version left behind with the usual umask.
        for (const path of [home, join(home, 'logs'), join(home, 'images')]) {
          await mkdir(path);
          await chmod(path, 0o755);
        }
        new SQLiteDatabase(join(home, 'database.sqlite')).close();
        await writeFile(join(home, '.env'), '');
        for (const name of ['database.sqlite', '.env']) await chmod(join(home, name), 0o644);

        expect(
          await modesWhileServing(running, [
            '.',
            'logs',
            'images',
            '.env',
            'database.sqlite',
            'database.sqlite-wal',
          ])
        ).toEqual({
          '.': '750',
          logs: '750',
          images: '750',
          '.env': '640',
          'database.sqlite': '640',
          'database.sqlite-wal': '640',
        });
      } finally {
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'keeps an old generated image that its database does not know',
    async () => {
      // What a hub finds after somebody put an older copy of the database back: the image was
      // made later, and only the newer database, kept aside, still lists it.
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-unknown-image-' });
      const imagesDir = join(running.tempDir, 'images');
      const image = join(
        imagesDir,
        'generated-1700000000000-0b3d1f0e-6a51-4d6e-9a53-0d6f2f1f7a10.png'
      );
      await mkdir(imagesDir);
      await writeFile(image, 'a mango');
      const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      await utimes(image, monthAgo, monthAgo);
      try {
        running.spawn((port) => ({
          cmd: ['bun', ENTRY, '__serve', String(port)],
          env: {
            ...serverEnv(running.tempDir, port),
            DATABASE_PATH: join(running.tempDir, 'database.sqlite'),
            IMAGES_DIR: imagesDir,
            BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
          },
        }));
        await running.waitUntilReady(() => probeHealthOnce('127.0.0.1', running.port), {
          label: 'health of the Hub with an unknown image',
          timeoutMs: START_TIMEOUT_MS,
        });
        // A graceful stop waits for the background work of the start.
        await running.stop(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM', EXIT_TIMEOUT_MS);

        expect(await readdir(imagesDir)).toEqual([basename(image)]);
      } finally {
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'leaves the uploads root absent when backup owns the configured database',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-backup-lock-' });
      const database = join(running.tempDir, 'database.sqlite');
      const uploads = join(running.tempDir, 'absent', 'uploads');
      const release = await acquireCaptureLock(database);
      try {
        running.spawn({
          cmd: ['bun', ENTRY, '__serve', String(running.port)],
          env: {
            ...serverEnv(running.tempDir, running.port),
            DATABASE_PATH: database,
            UPLOADS_DIR: uploads,
            BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
          },
        });
        expect(await running.waitForExit(EXIT_TIMEOUT_MS)).toBe(1);
        expect(running.diagnostics()).toContain('capture lock cannot be acquired');
        expect(await probeHealthOnce('127.0.0.1', running.port)).toBe(false);
        expect(existsSync(uploads)).toBe(false);
      } finally {
        await release();
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'says from serve -d which version can open a database that a newer one updated',
    async () => {
      const running = await createManagedProcessFixture({ tempPrefix: 'mango-newer-database-' });
      const databasePath = join(running.tempDir, 'database.sqlite');
      const env = {
        ...serverEnv(running.tempDir, running.port),
        DATABASE_PATH: databasePath,
        BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
      };
      try {
        const migrate = Bun.spawnSync({
          cmd: ['bun', join(import.meta.dir, '../../../src/db/migrate.ts')],
          env,
        });
        expect(migrate.exitCode, migrate.stderr.toString()).toBe(0);
        const database = new SQLiteDatabase(databasePath);
        const lastMigration = '999_from_a_newer_version';
        database
          .query('INSERT INTO kysely_migration (name, timestamp) VALUES (?, ?)')
          .run(lastMigration, new Date().toISOString());
        database
          .query('INSERT INTO hub_schema_versions VALUES (?, ?, ?)')
          .run('9.8.7', lastMigration, Date.now() + 1);
        database.close();

        running.spawn({ cmd: ['bun', ENTRY, 'serve', String(running.port), '-d'], env });

        expect(await running.waitForExit(EXIT_TIMEOUT_MS)).toBe(1);
        expect(running.diagnostics()).toContain(
          'Server failed to start: the database was updated by version 9.8.7 of MangoStudio'
        );
        expect(running.diagnostics()).toContain('Logs: ');
        expect(running.diagnostics()).not.toContain('    at ');
      } finally {
        await running.cleanup();
        await running.assertReleased();
      }
    },
    TEST_TIMEOUT_MS
  );

  let fixture: ManagedProcessFixture | null = null;

  beforeEach(async () => {
    fixture = await createManagedProcessFixture({ tempPrefix: 'mango-serve-' });
  });

  afterEach(async () => {
    if (!fixture) return;
    await fixture.cleanup();
    await fixture.assertReleased();
    fixture = null;
  });

  /** Starts the server and waits until it is healthy and has written its state file. */
  async function startServing(
    running: ManagedProcessFixture,
    preload?: string,
    {
      ambient = process.env,
      databasePath = ':memory:',
    }: {
      ambient?: NodeJS.ProcessEnv;
      databasePath?: string;
    } = {}
  ): Promise<{ pid: number | undefined; pidFile: string }> {
    const { tempDir: home } = running;
    const pidFile = join(home, '.mango', 'run', 'server.json');

    running.spawn((port) => ({
      cmd: ['bun', ...(preload ? ['--preload', preload] : []), ENTRY, '__serve', String(port)],
      env: {
        ...serverEnv(home, port, ambient),
        DATABASE_PATH: databasePath,
        BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
      },
    }));

    // The port can change while waiting (see `ManagedProcessFixture.spawn`), so each probe
    // reads it from the fixture.
    await running.waitUntilReady(() => probeHealthOnce('127.0.0.1', running.port), {
      label: 'server health on the fixture loopback port',
      timeoutMs: START_TIMEOUT_MS,
      intervalMs: 150,
    });
    await running.waitUntilReady(() => existsSync(pidFile), {
      label: `server state file ${pidFile}`,
      timeoutMs: START_TIMEOUT_MS,
    });
    return { pid: running.child?.pid, pidFile };
  }

  it(
    'listens, serves health, and writes its state',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');

      const { pid, pidFile } = await startServing(fixture);

      const state = JSON.parse(await readFile(pidFile, 'utf8'));
      expect(state.pid).toBe(pid);
      expect(state.port).toBe(fixture.port);
      expect(state.host).toBe('127.0.0.1');
    },
    TEST_TIMEOUT_MS
  );

  it(
    'keeps inherited state roots private in the managed server child',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const external = await mkdtemp(join(tmpdir(), 'mango-serve-external-'));
      const keys = [
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_STATE_HOME',
        'XDG_CACHE_HOME',
        'XDG_RUNTIME_DIR',
        'XDG_CONFIG_DIRS',
        'XDG_DATA_DIRS',
        'APPDATA',
        'LOCALAPPDATA',
      ];
      const preload = join(fixture.tempDir, 'state-root-probe.ts');
      const reportFile = join(fixture.tempDir, 'state-roots.json');
      try {
        await writeFile(
          preload,
          `
        import { mkdirSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const roots = Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key]]));
        for (const [key, root] of Object.entries(roots)) {
          mkdirSync(join(root, 'fixture'), { recursive: true });
          writeFileSync(join(root, 'fixture', key), 'private fixture state');
        }
        writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(roots));
      `
        );
        const ambient = { ...process.env };
        for (const key of keys) ambient[key] = external;
        await startServing(fixture, preload, { ambient });
        const roots = JSON.parse(await readFile(reportFile, 'utf8'));
        for (const key of keys) {
          const path = relative(fixture.tempDir, roots[key]);
          expect(path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path), key).toBe(false);
        }
        expect(await readdir(external)).toEqual([]);
      } finally {
        await removeFixtureDir({ role: 'start-server', path: external });
      }
    },
    TEST_TIMEOUT_MS
  );

  it.each([
    {
      label: 'unconfigured foreground serve',
      target: undefined,
      envHost: undefined,
      expected: 'localhost',
    },
    {
      label: 'foreground CLI host over API_HOST',
      target: '127.0.0.1',
      envHost: '0.0.0.0',
      expected: '127.0.0.1',
    },
  ])(
    '$label binds the expected interface',
    async (entry) => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const running = fixture;
      const home = running.tempDir;
      const pidFile = join(home, '.mango', 'run', 'server.json');
      running.spawn((port) => ({
        cmd: ['bun', ENTRY, 'serve', entry.target ? `${entry.target}:${port}` : String(port)],
        env: {
          ...serverEnv(home, port),
          API_HOST: entry.envHost,
          BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
        },
      }));
      await running.waitUntilReady(() => probeHealthOnce(entry.expected, running.port), {
        label: `server health on ${entry.expected} at the fixture loopback port`,
        timeoutMs: START_TIMEOUT_MS,
      });
      await waitForState(pidFile);
      const state = JSON.parse(await readFile(pidFile, 'utf8'));
      expect(state.host).toBe(entry.expected);
      expect(state.port).toBe(running.port);
    },
    TEST_TIMEOUT_MS
  );

  // Windows has no SIGTERM: a kill there terminates the process, so no handler runs.
  it.skipIf(process.platform === 'win32')(
    'cleans sessions, terminals and runtimes before awaiting active HTTP drain',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const preload = fileURLToPath(
        new URL('../../support/fixtures/shutdown-dependent-stream.ts', import.meta.url)
      );
      const { pid, pidFile } = await startServing(fixture, preload);
      if (!pid) throw new Error('Expected the fixture server PID.');
      const response = await fetch(`http://127.0.0.1:${fixture.port}/__shutdown-stream`);
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Expected a live shutdown-dependent response body.');
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('stream-ready');
      const socket = new WebSocket(`ws://127.0.0.1:${fixture.port}/__shutdown-socket`);
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Fixture WebSocket did not become ready.')),
            5000
          );
          socket.onmessage = () => {
            clearTimeout(timer);
            resolve();
          };
          socket.onerror = () => {
            clearTimeout(timer);
            reject(new Error('Fixture WebSocket failed to connect.'));
          };
        });
        expect(socket.readyState).toBe(WebSocket.OPEN);
        process.kill(pid, 'SIGTERM');
        expect(await fixture.waitForExit(EXIT_TIMEOUT_MS)).toBe(0);
        const diagnostics = fixture.diagnostics();
        expect(diagnostics).toContain('shutdown-fixture:external-reaped');
        expect(diagnostics).toContain('shutdown-fixture:terminals-closed');
        expect(diagnostics).toContain('shutdown-fixture:runtime-closed');
        expect(existsSync(pidFile)).toBe(false);
      } finally {
        socket.close();
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
    TEST_TIMEOUT_MS
  );

  /** Starts a reply of `words` words, 100 ms each, and resolves once its first words arrived. */
  async function startSlowReply(running: ManagedProcessFixture, database: string, words: number) {
    const preload = fileURLToPath(
      new URL('../../support/fixtures/slow-reply-hub.ts', import.meta.url)
    );
    await startServing(running, preload, { databasePath: database });
    const origin = `http://127.0.0.1:${running.port}`;
    const seed = await fetch(`${origin}/__seed?words=${words}`, { method: 'POST' });
    const { chatId } = (await seed.json()) as { chatId: string };
    const response = await fetch(`${origin}/api/respond/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, prompt: 'Go', model: 'slow-reply-model' }),
    });
    expect(`status ${response.status}`).toBe('status 200');
    const recorder = new SseRecorder(response);
    await recorder.readUntil((event) => event.type === 'text');
    return recorder;
  }

  /** The stored assistant message, read from the database of a hub that has exited. */
  function readStoredReply(database: string) {
    const stored = new SQLiteDatabase(database, { readonly: true });
    try {
      const row = stored
        .query<{ text: string; parts: string; isGenerating: number }, []>(
          "SELECT text, parts, isGenerating FROM messages WHERE role = 'ai'"
        )
        .get();
      if (!row)
        throw new Error('(slow reply): expected a stored assistant message | received: none');
      const parts = JSON.parse(row.parts) as Array<{
        type: string;
        status?: string;
        reasonCode?: string;
      }>;
      const checkpoint = parts.find((part) => part.type === 'turn_checkpoint');
      return {
        words: row.text.trim().split(' ').length,
        isGenerating: row.isGenerating,
        status: checkpoint?.status,
        reasonCode: checkpoint?.reasonCode,
      };
    } finally {
      stored.close();
    }
  }

  it.skipIf(process.platform === 'win32')(
    'stops during a long reply: grace first, then the reply is stored as interrupted',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const database = join(fixture.tempDir, 'long-reply.sqlite');
      const recorder = await startSlowReply(fixture, database, 400);
      const reading = recorder.finish();

      const exitCode = await fixture.stop('SIGTERM', EXIT_TIMEOUT_MS);

      expect(`exit ${exitCode}`).toBe('exit 0');
      await reading;
      const reply = readStoredReply(database);
      expect(reply).toMatchObject({
        isGenerating: 0,
        status: 'interrupted',
        reasonCode: 'server_restart',
      });
      // About 50 words fit in the 5 s grace; a reply cut at once has a handful.
      expect(reply.words).toBeGreaterThan(20);
      const trace = fixture.diagnostics();
      const aborted = trace.indexOf('shutdown-fixture:reply-aborted:server_restart');
      expect(aborted).toBeGreaterThan(-1);
      expect(trace.indexOf('shutdown-fixture:runtime-closing')).toBeGreaterThan(aborted);
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'lets a reply that ends within the grace finish before its runtimes close',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const database = join(fixture.tempDir, 'short-reply.sqlite');
      const recorder = await startSlowReply(fixture, database, 20);
      const reading = recorder.finish();

      const exitCode = await fixture.stop('SIGTERM', EXIT_TIMEOUT_MS);

      expect(`exit ${exitCode}`).toBe('exit 0');
      const events = await reading;
      expect(events.at(-1)).toMatchObject({ type: 'done' });
      expect(readStoredReply(database)).toMatchObject({
        words: 20,
        isGenerating: 0,
        status: 'completed',
      });
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'exits cleanly and removes its state on SIGTERM',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const { pidFile } = await startServing(fixture);

      const exitCode = await fixture.stop('SIGTERM', EXIT_TIMEOUT_MS);

      expect(exitCode).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'removes its state and exits cleanly when runtime teardown fails',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const preload = fileURLToPath(
        new URL('../../support/fixtures/failing-runtime-shutdown.ts', import.meta.url)
      );
      const { pidFile } = await startServing(fixture, preload);

      expect(await fixture.stop('SIGTERM', EXIT_TIMEOUT_MS)).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
      expect(fixture.diagnostics()).toContain('fixture runtime teardown failed');
      expect(fixture.diagnostics()).toContain('Runtime connection teardown failed during shutdown');
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'reports a failed HTTP drain, removes state and releases ownership at process exit',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const preload = fileURLToPath(
        new URL('../../support/fixtures/failing-http-shutdown.ts', import.meta.url)
      );
      const database = join(fixture.tempDir, 'drain-failure.sqlite');
      const { pidFile } = await startServing(fixture, preload, { databasePath: database });
      expect(await fixture.stop('SIGTERM', EXIT_TIMEOUT_MS)).toBe(1);
      expect(fixture.diagnostics()).toContain('fixture HTTP drain failed');
      expect(existsSync(pidFile)).toBe(false);
      const release = await acquireCaptureLock(database);
      await release();
      const reopened = new SQLiteDatabase(database, { readonly: true });
      try {
        expect(reopened.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      } finally {
        reopened.close();
      }
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'reports a hung HTTP drain as a timed-out failure and retains ownership until exit',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const running = fixture;
      const preload = fileURLToPath(
        new URL('../../support/fixtures/hung-http-shutdown.ts', import.meta.url)
      );
      const database = join(running.tempDir, 'hung-drain.sqlite');
      const { pidFile } = await startServing(running, preload, { databasePath: database });
      const stopped = running.stop('SIGTERM', EXIT_TIMEOUT_MS);
      await running.waitUntilReady(
        () => running.diagnostics().includes('shutdown-fixture: HTTP drain will not settle'),
        { label: 'hung HTTP drain', timeoutMs: START_TIMEOUT_MS }
      );
      await expect(acquireCaptureLock(database)).rejects.toThrow('already in use');
      expect(await stopped).toBe(1);
      expect(running.diagnostics()).toContain('Shutdown did not complete within 2000ms');
      expect(existsSync(pidFile)).toBe(true);
      const release = await acquireCaptureLock(database);
      await release();
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'keeps capture ownership while concurrent handle stops wait for the same HTTP drain',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const running = fixture;
      const entry = fileURLToPath(
        new URL('../../support/fixtures/gated-duplicate-server-stop.ts', import.meta.url)
      );
      const database = join(running.tempDir, 'duplicate-stop.sqlite');
      running.spawn((port) => ({
        cmd: ['bun', entry],
        env: {
          ...serverEnv(running.tempDir, port),
          DATABASE_PATH: database,
          BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
        },
      }));
      const checkpoint = 'shutdown-fixture: duplicate stop while HTTP drain is gated';
      try {
        await running.waitUntilReady(
          () => running.child?.exitCode !== null || running.diagnostics().includes(checkpoint),
          { label: 'duplicate handle stop during HTTP drain', timeoutMs: START_TIMEOUT_MS }
        );
        expect(running.diagnostics()).toContain(checkpoint);
        const ownership = await acquireCaptureLock(database).then(
          async (release) => {
            await release();
            return 'capture lock was available during HTTP drain';
          },
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
        expect(ownership).toContain('already in use');
      } finally {
        running.child?.kill('SIGUSR2');
      }
      expect(await running.waitForExit(EXIT_TIMEOUT_MS)).toBe(0);
      const release = await acquireCaptureLock(database);
      await release();
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'releases the capture lock and reports the error when closing the database fails',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const running = fixture;
      const entry = fileURLToPath(
        new URL('../../support/fixtures/failing-database-close-stop.ts', import.meta.url)
      );
      const database = join(running.tempDir, 'failed-database-close.sqlite');
      running.spawn((port) => ({
        cmd: ['bun', entry],
        env: {
          ...serverEnv(running.tempDir, port),
          DATABASE_PATH: database,
          BETTER_AUTH_SECRET: VALID_AUTH_SECRET,
        },
      }));
      try {
        await running.waitUntilReady(
          () =>
            running.child?.exitCode !== null ||
            running.diagnostics().includes('shutdown-fixture: stop'),
          { label: 'stop outcome after a failed database close', timeoutMs: START_TIMEOUT_MS }
        );
        expect(running.diagnostics()).toContain(
          'shutdown-fixture: stop rejected with: fixture database close failed'
        );
        const ownership = await acquireCaptureLock(database).then(
          async (release) => {
            await release();
            return 'capture lock released';
          },
          (error: unknown) =>
            `expected the capture lock released after a failed database close | received: ${
              error instanceof Error ? error.message : String(error)
            }`
        );
        expect(ownership).toBe('capture lock released');
      } finally {
        running.child?.kill('SIGUSR2');
      }
      expect(await running.waitForExit(EXIT_TIMEOUT_MS)).toBe(0);
    },
    TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === 'win32')(
    'keeps the capture lock after HTTP closes until detached product work settles',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const running = fixture;
      const preload = fileURLToPath(
        new URL('../../support/fixtures/gated-product-operation-shutdown.ts', import.meta.url)
      );
      const database = join(running.tempDir, 'detached-operation.sqlite');
      await startServing(running, preload, { databasePath: database });
      const child = running.child;
      if (!child) throw new Error('Expected a running Hub child.');
      const checkpoint = 'shutdown-fixture: waiting for tracked product operation';
      child.kill('SIGTERM');
      await running.waitUntilReady(
        () => child.exitCode !== null || running.diagnostics().includes(checkpoint),
        { label: 'tracked operation drain or Hub exit', timeoutMs: START_TIMEOUT_MS }
      );
      expect(running.diagnostics()).toContain(checkpoint);
      expect(await probeHealthOnce('127.0.0.1', running.port)).toBe(false);
      await expect(acquireCaptureLock(database)).rejects.toThrow('already in use');

      child.kill('SIGUSR2');
      expect(await running.waitForExit(EXIT_TIMEOUT_MS)).toBe(0);
      const release = await acquireCaptureLock(database);
      await release();

      const reopened = new SQLiteDatabase(database, { readonly: true });
      try {
        expect(
          reopened
            .query(
              "SELECT name FROM sqlite_master WHERE name = 'fixture_finished_product_operation'"
            )
            .get()
        ).toEqual({ name: 'fixture_finished_product_operation' });
      } finally {
        reopened.close();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'exits before listening when the auth secret is missing',
    async () => {
      if (!fixture) throw new Error('Expected a managed process fixture.');
      const { port, tempDir: home } = fixture;

      fixture.spawn({
        cmd: ['bun', ENTRY, '__serve', String(port)],
        env: {
          ...serverEnv(home, port),
          BETTER_AUTH_SECRET: '   ',
        },
      });

      const exitCode = await fixture.waitForExit(EXIT_TIMEOUT_MS);

      expect(exitCode).toBe(1);
      expect(fixture.diagnostics()).toContain('BETTER_AUTH_SECRET is required');
      expect(await probeHealthOnce('127.0.0.1', port)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});

describe('waitForState', () => {
  it('waits for delayed state file creation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mango-state-wait-'));
    const pidFile = join(dir, 'server.json');

    try {
      setTimeout(() => void writeFile(pidFile, '{}'), 25);
      await waitForState(pidFile, 500);
      expect(existsSync(pidFile)).toBe(true);
    } finally {
      await removeFixtureDir({ role: 'start-server', path: dir });
    }
  });

  it('reports the missing state file path on timeout', async () => {
    const pidFile = join(tmpdir(), `missing-server-${crypto.randomUUID()}.json`);

    await expect(waitForState(pidFile, 25)).rejects.toThrow(
      `server state file was not created at ${pidFile} within 25ms`
    );
  });
});
