/**
 * Canonical Bun-test environment bootstrap, shared by the bunfig preload and
 * the test harness. One place owns the invariants every API test depends on:
 *
 *   1. The config singleton points at an isolated in-memory database and a
 *      managed temp config file — never the developer's real ~/.mango.
 *   2. All providers and tools are registered.
 *   3. The schema is migrated onto that in-memory database.
 *   4. The managed config file is reset between tests, so a config-file
 *      connector written by one test cannot leak into another test's reads.
 *   5. The canonical config is reinstalled both before and after every test, so
 *      no `loadConfigForTest` override survives the test that installed it —
 *      including into the next file's module evaluation.
 *   6. The tool registry is put back to its startup contents after every test
 *      (tool-registry-baseline.ts), so a suite that clears it cannot hide a
 *      built-in tool from the next file.
 *   7. The runtime connections a test file opened are closed when the next file
 *      starts, so runtime processes do not pile up (runtime-reaper.ts).
 *   8. Every module a test faked through `mockModule()` (tests/support/mocks/
 *      module-mocks.ts) is re-registered as the real one after that test.
 *   9. An in-memory keychain stands where the OS one is, emptied after every
 *      test (mocks/app-secret-store.ts).
 *
 * ## Bun preload await gotcha
 *
 * Bun does NOT block test-module loading on a preload's top-level `await`:
 * test files begin evaluating the moment the preload suspends. Anything a test
 * module needs at evaluation time (config + service registration) must
 * therefore run synchronously, before this function's first `await`. Migrations
 * may complete later — they only need to finish before the first test *runs*,
 * which is after the preload promise resolves.
 */

import { afterAll, afterEach, beforeEach } from 'bun:test';
import { mkdirSync } from 'node:fs';

import { DEFAULT_LIBRARY_LOCATION_SETTINGS } from '@mangostudio/shared/app-settings';
import { Migrator } from 'kysely/migration';

import { getDb } from '../../../src/db/database';
import { allMigrations } from '../../../src/db/migrations';
import {
  loadConfigForTest,
  TEST_MANAGED_CONFIG_DIR,
  TEST_MANAGED_CONFIG_PATH,
} from '../../../src/lib/config';
import { setLibraryLocationDefaultsForTest } from '../../../src/modules/app-settings/application/app-settings-service';
import { setChatGptLoopbackPortForTest } from '../../../src/modules/connectors/infrastructure/chatgpt/loopback-server';
import { resetGitRealtimeInvalidationsForTests } from '../../../src/modules/git/application/git-realtime-service';
import { setProviderSecretSyncTtlForTest } from '../../../src/services/providers/core/secret-service';
import { registerApplicationServices } from '../../../src/services/register-application-services';
import { getOwnRuntimeConnectionManager } from '../../../src/services/runtime-client/runtime-connection-manager';
import { installEmptyTestKeychain } from '../mocks/app-secret-store';
import { restoreMockedModules } from '../mocks/module-mocks';
import { removeFixtureDirSync } from '../remove-fixture-dir';
import { createRuntimeReaper } from './runtime-reaper';
import { captureToolRegistryBaseline, restoreToolRegistryBaseline } from './tool-registry-baseline';

/**
 * A foreign origin every API test runs with, standing in for a split deployment
 * where the frontend bundle is served from somewhere other than this API.
 *
 * Installed in the base test config so it is present by default; the CORS gate
 * in `app.ts` reads `getConfig().corsOrigins` per request (it used to snapshot
 * at module evaluation, which bound the gate to whatever config was live when
 * the first test file imported the app — an order dependence the shared-graph
 * lane exposed), so a test can prove the `server.allowedOrigins` setting
 * reaches the gate regardless of which file imported the app first.
 */
export const SPLIT_DEPLOYMENT_TEST_ORIGIN = 'https://studio.test';

/**
 * The auth block every test starts from. `loadConfigForTest({})` replaces the
 * installed config with bare defaults (empty secret), so a test that rebuilds
 * config and then reaches `getAuth()` re-supplies this instead of retyping it.
 */
export const BASE_TEST_AUTH = {
  secret: 'test-secret-at-least-32-characters-long',
  url: 'http://localhost:3001',
} as const;

/** Set synchronously once config + services are in place (DB migrations follow). */
let initialized = false;
/** Memoizes the one-time async setup so repeated calls share a single run. */
let setupPromise: Promise<void> | null = null;

/** Installs the canonical isolated test config singleton. Synchronous + idempotent. */
function installBaseTestConfig(): void {
  setLibraryLocationDefaultsForTest(DEFAULT_LIBRARY_LOCATION_SETTINGS);
  setProviderSecretSyncTtlForTest(0);
  // OpenAI's registered loopback port is a single machine-wide resource. Every
  // test that drives the ChatGPT sign-in flow takes an OS-assigned port instead,
  // so files running in different worker processes cannot evict each other — and
  // so a suite run never collides with a real `codex login`.
  setChatGptLoopbackPortForTest(0);
  loadConfigForTest({
    auth: { ...BASE_TEST_AUTH },
    // Same host/port the defaults already produce; the list is what differs.
    server: {
      host: '0.0.0.0',
      port: 3001,
      publicUrl: '',
      allowedOrigins: [SPLIT_DEPLOYMENT_TEST_ORIGIN],
    },
    // Files share one in-memory database, and many sign up an account of their own.
    security: { trustProxy: false, allowDirectLoopback: true, allowSignUp: true },
    database: { path: ':memory:' },
    configFilePath: TEST_MANAGED_CONFIG_PATH,
  });
}

/**
 * Removes the managed config file so a config-file connector written during one
 * test cannot be read by the next. The directory is recreated so config writers
 * (which expect a parent dir) keep working.
 */
function resetManagedConfigFile(): void {
  removeFixtureDirSync({ role: 'test-environment', path: TEST_MANAGED_CONFIG_DIR });
  mkdirSync(TEST_MANAGED_CONFIG_DIR, { recursive: true });
}

/**
 * Removes the managed directory for good. The path is scoped by pid, so without
 * this every test process leaves one behind in the user's home directory —
 * `process.on('exit')` does not run under the Bun test runner, but an `afterAll`
 * registered here does, once per isolate under `--isolate` and once per process
 * without it.
 */
function removeManagedConfigDir(): void {
  removeFixtureDirSync({ role: 'test-environment', path: TEST_MANAGED_CONFIG_DIR });
}

/** Runs every migration against the in-memory test database. */
async function migrateTestDatabase(): Promise<void> {
  const migrator = new Migrator({
    db: getDb(),
    provider: { getMigrations: () => Promise.resolve(allMigrations) },
  });

  const { error } = await migrator.migrateToLatest();
  if (error) {
    console.error('[test-environment] Migration failed:', error);
    process.exit(1);
  }
}

/**
 * Prepares the shared test environment exactly once per process.
 * // Usage: await setupTestEnvironment()
 */
export function setupTestEnvironment(): Promise<void> {
  if (setupPromise) return setupPromise;

  // Synchronous phase — must complete before the first `await` below so test
  // modules see config + registered services as soon as the preload suspends.
  installEmptyTestKeychain();
  resetManagedConfigFile();
  installBaseTestConfig();
  registerApplicationServices();
  const toolRegistryBaseline = captureToolRegistryBaseline();
  initialized = true;
  // `Bun.main` is the test file that is running.
  const runtimes = createRuntimeReaper(getOwnRuntimeConnectionManager, () => Bun.main);

  // Per-test isolation. beforeEach reinstalls the canonical config so no test
  // inherits another's overrides; afterEach clears the managed config file so
  // config-file connector writes never leak forward. A test that needs custom
  // config still overrides it in its own beforeEach (which runs after this one).
  //
  // afterEach reinstalls the config too, because beforeEach alone leaves a tail:
  // a file's last override stays installed until the *next test's* beforeEach,
  // and the next file's module evaluation and `beforeAll` hooks both run before
  // that. In the unisolated `api-integration` lane those are the moments that
  // read config into module-level state — the window that once dropped
  // `server.allowedOrigins` for a whole shard. Restoring here closes it for
  // every file at once, so no future override needs its own teardown.
  //
  // Reinstalling rather than `resetConfig()`: a null singleton makes the next
  // `getConfig()` load from disk, which the safety net in `src/lib/config.ts`
  // then has to catch. The canonical test config is the idempotent teardown.
  //
  // Hook order (checked by `unit/support/hook-order.test.ts`): every suite-local
  // `afterEach` runs before this preload-registered one, so a local teardown
  // that still reads its own override sees it. `describe` scopes unwind
  // inner→outer, then the file's own top-level hooks run, then the preload's.
  // Hooks that share one scope run in registration order.
  beforeEach(installBaseTestConfig);
  beforeEach(() => runtimes.beforeTest());
  afterEach(async () => {
    runtimes.afterTest();
    resetManagedConfigFile();
    installBaseTestConfig();
    installEmptyTestKeychain();
    // A suite that clears or swaps tools without restoring them would hide
    // `generate_image` (and the rest) from every later file in this process.
    restoreToolRegistryBaseline(toolRegistryBaseline);
    // A file mutation arms a 500 ms git refresh. Left pending, it fired in the
    // next file and resolved its repository through Local as the old file's
    // user, which withdrew the new file's attestation mid-test (#2662).
    resetGitRealtimeInvalidationsForTests();
    // Per test rather than `afterAll`: a preload-registered `afterAll` fires once per
    // process in the unisolated lane, not once per file, so it would not stop a fake
    // leaking into the next file. A no-op unless a test faked a module.
    await restoreMockedModules();
  });
  // Once per isolate under `--isolate`, once per process without it.
  afterAll(async () => {
    await runtimes.releaseAll();
    removeManagedConfigDir();
  });

  setupPromise = migrateTestDatabase();
  return setupPromise;
}

/**
 * Throws an actionable error when the test environment was never initialized —
 * almost always because tests were started from the wrong directory, so Bun
 * never loaded the workspace `bunfig.toml` preload.
 * // Usage: assertTestEnvironmentReady('createApiTestApp')
 */
export function assertTestEnvironmentReady(usage: string): void {
  if (initialized) return;

  throw new Error(
    `${usage} was called before the API test environment was initialized. ` +
      'This usually means the test runner did not load the preload, which happens ' +
      'when API tests are started from the repository root. Run them from the ' +
      'workspace instead:\n' +
      '  bun run --filter @mangostudio/api test:unit\n' +
      '  bun run --filter @mangostudio/api test:integration\n' +
      'or `cd apps/api && bun test`. See docs/reference/testing.md.'
  );
}
