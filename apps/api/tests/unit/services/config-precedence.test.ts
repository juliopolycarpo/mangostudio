/**
 * Regression tests for configuration loading precedence.
 *
 * Verifies the hierarchy documented in config.ts:
 *   1. process.env   (highest priority)
 *   2. .env next to config.toml (file overrides)
 *   3. config.toml
 *   4. Process-only MANGOSTUDIO_DEFAULT_API_HOST fallback (host only)
 *   5. Hardcoded defaults
 *
 * Uses temporary TOML files in /tmp so the tests do not depend on the
 * presence of ~/.mango/config.toml in the developer's environment.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CliError } from '../../../src/cli/errors';
import {
  getConfigEnvFilePath,
  loadConfig,
  loadConfigForTest,
  parseBooleanFlag,
  resetConfig,
  resetFrontendPortDeprecationWarning,
  RUNTIME_CONFIG_ENV_KEYS,
  TEST_MANAGED_CONFIG_DIR,
} from '../../../src/lib/config';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const TMP_DIR = join('/tmp', `mango-config-test-${process.pid}`);
const TMP_TOML = join(TMP_DIR, 'config.toml');

const WATCHED_ENV_KEYS = [
  'API_PORT',
  'API_HOST',
  'MANGOSTUDIO_DEFAULT_API_HOST',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DATABASE_PATH',
  'UPLOADS_DIR',
  'IMAGES_DIR',
  'TRUST_PROXY',
  'ALLOW_DIRECT_LOOPBACK',
  'ALLOW_SIGN_UP',
  'MANGO_UPDATES_CHECK',
  'MANGO_UPDATES_CHANNEL',
  'MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR',
  'MANGO_LIBRARY_BACKUP_DIR',
  'MANGO_LIBRARY_BACKUP_RETENTION_COUNT',
  'MANGO_LIBRARY_BACKUP_RETENTION_BYTES',
  'MANGO_CHECKPOINTS_MAX_FILE_BYTES',
  'MANGO_ENV_LTS_REFRESH',
  'MANGO_ENV_INSTALLS_ENABLED',
  'MANGO_CONTAINER',
  'MANGO_TERMINAL_ENABLED',
  'MANGO_TERMINAL_IDLE_TIMEOUT_MINUTES',
  'MANGO_TERMINAL_MAX_SESSIONS_PER_USER',
  'MANGO_TERMINAL_SCROLLBACK_KIB',
  'FRONTEND_PORT',
  'ALLOWED_ORIGINS',
];

function saveEnv(): Record<string, string | undefined> {
  return Object.fromEntries(WATCHED_ENV_KEYS.map((k) => [k, process.env[k]]));
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
}

describe('config precedence', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    mkdirSync(TMP_DIR, { recursive: true });
    savedEnv = saveEnv();
    for (const k of WATCHED_ENV_KEYS) delete process.env[k];
    resetConfig();
  });

  afterEach(() => {
    resetConfig();
    restoreEnv(savedEnv);
    removeFixtureDirSync({ role: 'config-precedence', path: TMP_DIR });
  });

  test('loads server.port from config.toml', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 4242\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.server.port).toBe(4242);
  });

  test('uses hardcoded default when config.toml is absent', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.server.port).toBe(3001);
    expect(cfg.server.host).toBe('localhost');
  });

  test.each(['Dockerfile', 'Dockerfile.alpine'])(
    '%s image host default preserves a restricted TOML bind',
    (dockerfile) => {
      const source = readFileSync(resolve(import.meta.dir, '../../../../..', dockerfile), 'utf8');
      const declaration = /^ENV (API_HOST|MANGOSTUDIO_DEFAULT_API_HOST)=(.+)$/m.exec(source);
      const key = declaration?.[1];
      const value = declaration?.[2];
      if (!key || !value) throw new Error(`${dockerfile}: expected a host ENV declaration`);
      process.env[key] = value;
      writeFileSync(TMP_TOML, '[server]\nhost = "127.0.0.1"\n');

      expect(loadConfig(TMP_TOML).server.host).toBe('127.0.0.1');
    }
  );

  test.each([undefined, ''])('ignores an absent or empty image fallback %p', (fallback) => {
    if (fallback !== undefined) process.env.MANGOSTUDIO_DEFAULT_API_HOST = fallback;
    const cfg = loadConfig(TMP_TOML);
    expect(cfg.server.host).toBe('localhost');
    expect(cfg.auth.url).toBe('http://localhost:3001');
    expect(cfg.corsOrigins).toEqual(['http://localhost:3001', 'http://127.0.0.1:3001']);
  });

  test('image fallback is below TOML, adjacent .env and process host', () => {
    process.env.MANGOSTUDIO_DEFAULT_API_HOST = '0.0.0.0';
    expect(RUNTIME_CONFIG_ENV_KEYS).toContain('MANGOSTUDIO_DEFAULT_API_HOST');
    const cfg = loadConfig(TMP_TOML);
    expect(cfg.server.host).toBe('0.0.0.0');
    expect(cfg.auth.url).toBe('http://localhost:3001');
    expect(cfg.corsOrigins).toEqual([
      'http://localhost:3001',
      'http://127.0.0.1:3001',
      'http://0.0.0.0:3001',
    ]);
    writeFileSync(TMP_TOML, '[server]\nhost = "127.0.0.1"\n');
    expect(loadConfig(TMP_TOML).server.host).toBe('127.0.0.1');
    writeFileSync(join(TMP_DIR, '.env'), 'API_HOST=192.0.2.10\n');
    expect(loadConfig(TMP_TOML).server.host).toBe('192.0.2.10');
    process.env.API_HOST = '192.0.2.11';
    expect(loadConfig(TMP_TOML).server.host).toBe('192.0.2.11');
  });

  test('image fallback is process-only and does not leak into test config', () => {
    writeFileSync(join(TMP_DIR, '.env'), 'MANGOSTUDIO_DEFAULT_API_HOST=0.0.0.0\n');
    expect(loadConfig(TMP_TOML).server.host).toBe('localhost');
    process.env.MANGOSTUDIO_DEFAULT_API_HOST = '0.0.0.0';
    expect(loadConfigForTest().server.host).toBe('localhost');
  });

  test('process.env API_PORT overrides config.toml server.port', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 4242\n');
    process.env.API_PORT = '9999';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.server.port).toBe(9999);
  });

  test('process.env API_PORT overrides hardcoded default', () => {
    process.env.API_PORT = '7777';

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.server.port).toBe(7777);
  });

  test('unrelated fields keep their config.toml values when process.env overrides another field', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 4242\nhost = "0.0.0.0"\n');
    process.env.API_PORT = '9999';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.server.port).toBe(9999);
    expect(cfg.server.host).toBe('0.0.0.0');
  });

  test('invalid API_PORT in process.env falls back to config.toml value', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 4242\n');
    process.env.API_PORT = 'not-a-number';

    const cfg = loadConfig(TMP_TOML);

    // applyEnvOverrides: Number('not-a-number') = NaN; NaN || existing = existing
    expect(cfg.server.port).toBe(4242);
  });

  test('loads auth.secret from config.toml', () => {
    writeFileSync(TMP_TOML, '[auth]\nsecret = "toml-secret-at-least-32-characters"\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.auth.secret).toBe('toml-secret-at-least-32-characters');
  });

  test('loads BETTER_AUTH_SECRET from .env next to config.toml', () => {
    writeFileSync(TMP_TOML, '[auth]\nsecret = "toml-secret-at-least-32-characters"\n');
    writeFileSync(
      join(TMP_DIR, '.env'),
      'BETTER_AUTH_SECRET="env-secret-at-least-32-characters"\n'
    );

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.auth.secret).toBe('env-secret-at-least-32-characters');
  });

  test('ignores comments and malformed .env lines while applying valid overrides', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 4242\n');
    writeFileSync(join(TMP_DIR, '.env'), '# comment\nMALFORMED\n=value\nAPI_PORT=5555\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.server.port).toBe(5555);
  });

  test('process.env BETTER_AUTH_SECRET overrides .env', () => {
    writeFileSync(
      join(TMP_DIR, '.env'),
      'BETTER_AUTH_SECRET="env-secret-at-least-32-characters"\n'
    );
    process.env.BETTER_AUTH_SECRET = 'process-secret-at-least-32-characters';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.auth.secret).toBe('process-secret-at-least-32-characters');
  });

  test('an explicit wildcard still uses localhost for auth.url', () => {
    writeFileSync(TMP_TOML, '[server]\nhost = "0.0.0.0"\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.server.host).toBe('0.0.0.0');
    expect(cfg.auth.url).toBe('http://localhost:3001');
  });

  test('server.host and its overrides retain their bind precedence', () => {
    writeFileSync(TMP_TOML, '[server]\nhost = "192.168.1.5"\n');
    expect(loadConfig(TMP_TOML).server.host).toBe('192.168.1.5');

    resetConfig();
    writeFileSync(join(TMP_DIR, '.env'), 'API_HOST=0.0.0.0\n');
    expect(loadConfig(TMP_TOML).server.host).toBe('0.0.0.0');

    resetConfig();
    process.env.API_HOST = '127.0.0.1';
    expect(loadConfig(TMP_TOML).server.host).toBe('127.0.0.1');
  });

  test('auth.url uses an explicit non-wildcard host from config.toml', () => {
    writeFileSync(TMP_TOML, '[server]\nhost = "192.168.1.5"\nport = 4000\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.auth.url).toBe('http://192.168.1.5:4000');
  });

  test('defaults images.dir to ~/.mango/images', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.images.dir).toBe(join(process.env.HOME ?? '', '.mango', 'images'));
  });

  test('defaults database.path and uploads.dir to ~/.mango', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.database.path).toBe(join(process.env.HOME ?? '', '.mango', 'database.sqlite'));
    expect(cfg.uploads.dir).toBe(join(process.env.HOME ?? '', '.mango', 'uploads'));
  });

  test('defaults .env path to ~/.mango next to config.toml', () => {
    expect(getConfigEnvFilePath()).toBe(join(process.env.HOME ?? '', '.mango', '.env'));
  });

  test('process.env IMAGES_DIR overrides the default images directory', () => {
    process.env.IMAGES_DIR = './tmp/generated-images';

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.images.dir).toBe(resolve(import.meta.dir, '../../../../../tmp/generated-images'));
  });

  test('security.trustProxy defaults to false', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.security.trustProxy).toBe(false);
  });

  test('loads security.trustProxy from config.toml', () => {
    writeFileSync(TMP_TOML, '[security]\ntrustProxy = true\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.security.trustProxy).toBe(true);
  });

  test('process.env TRUST_PROXY overrides config.toml security.trustProxy', () => {
    writeFileSync(TMP_TOML, '[security]\ntrustProxy = true\n');
    process.env.TRUST_PROXY = '0';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.security.trustProxy).toBe(false);
  });

  test('process.env TRUST_PROXY enables trust over the default', () => {
    process.env.TRUST_PROXY = 'true';

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.security.trustProxy).toBe(true);
  });

  // Defaults on: turning it off refuses a request a proxy forwarded without
  // X-Forwarded-For, which is a hardening an operator opts into rather than one
  // an upgrade hands them.
  test('security.allowDirectLoopback defaults to true', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.security.allowDirectLoopback).toBe(true);
  });

  test('loads security.allowDirectLoopback from config.toml', () => {
    writeFileSync(TMP_TOML, '[security]\ntrustProxy = true\nallowDirectLoopback = false\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.security.allowDirectLoopback).toBe(false);
  });

  test('process.env ALLOW_DIRECT_LOOPBACK overrides config.toml', () => {
    writeFileSync(TMP_TOML, '[security]\nallowDirectLoopback = false\n');
    process.env.ALLOW_DIRECT_LOOPBACK = 'true';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.security.allowDirectLoopback).toBe(true);
  });

  test('security.allowSignUp is off unless the configuration opens it', () => {
    expect(loadConfig(join(TMP_DIR, 'nonexistent.toml')).security.allowSignUp).toBe(false);

    writeFileSync(TMP_TOML, '[security]\nallowSignUp = true\n');
    expect(loadConfig(TMP_TOML).security.allowSignUp).toBe(true);

    process.env.ALLOW_SIGN_UP = 'false';
    expect(loadConfig(TMP_TOML).security.allowSignUp).toBe(false);
  });

  test('updates.check defaults to true', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.updates.check).toBe(true);
  });

  test('loads updates.check from config.toml', () => {
    writeFileSync(TMP_TOML, '[updates]\ncheck = false\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.updates.check).toBe(false);
  });

  test('process.env MANGO_UPDATES_CHECK overrides config.toml updates.check', () => {
    writeFileSync(TMP_TOML, '[updates]\ncheck = false\n');
    process.env.MANGO_UPDATES_CHECK = 'true';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.updates.check).toBe(true);
  });

  test('updates.channel defaults to null (this build’s own channel)', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.updates.channel).toBeNull();
  });

  test('loads updates.channel from config.toml', () => {
    writeFileSync(TMP_TOML, '[updates]\nchannel = "canary"\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.updates.channel).toBe('canary');
  });

  test('rejects an unrecognized config.toml updates.channel value instead of silently ignoring it', () => {
    // Previously fell back to the build's own channel with no diagnostic — a
    // typo like "nightly" produced update behavior that matched nothing the
    // operator wrote, and nothing said why.
    writeFileSync(TMP_TOML, '[updates]\nchannel = "nightly"\n');

    expect(() => loadConfig(TMP_TOML)).toThrow(
      'Invalid updates.channel (config.toml): "nightly" is not a channel. It must be "stable" or "canary".'
    );
    expect(() => loadConfig(TMP_TOML)).toThrow(CliError);
  });

  test('rejects an unrecognized MANGO_UPDATES_CHANNEL value instead of silently ignoring it', () => {
    process.env.MANGO_UPDATES_CHANNEL = 'nightly';

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(
      'Invalid updates.channel (MANGO_UPDATES_CHANNEL): "nightly" is not a channel. It must be "stable" or "canary".'
    );
    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(CliError);
  });

  test('process.env MANGO_UPDATES_CHANNEL overrides config.toml updates.channel', () => {
    writeFileSync(TMP_TOML, '[updates]\nchannel = "canary"\n');
    process.env.MANGO_UPDATES_CHANNEL = 'stable';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.updates.channel).toBe('stable');
  });

  test('keeps live Node LTS refresh opt-in and lets env override TOML', () => {
    writeFileSync(TMP_TOML, '[environments]\nlts_refresh = true\n');
    process.env.MANGO_ENV_LTS_REFRESH = 'false';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.environments.ltsRefresh).toBe(false);
  });

  test('keeps environment installs disabled by default and lets env override TOML', () => {
    const defaults = loadConfig(join(TMP_DIR, 'nonexistent.toml'));
    expect(defaults.environments.installsEnabled).toBe(false);

    resetConfig();
    writeFileSync(TMP_TOML, '[environments]\ninstalls_enabled = false\n');
    process.env.MANGO_ENV_INSTALLS_ENABLED = 'true';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.environments.installsEnabled).toBe(true);
  });

  test('exposes container detection and lets MANGO_CONTAINER force it on', () => {
    const defaults = loadConfig(join(TMP_DIR, 'nonexistent.toml'));
    expect(defaults.environments.container).toBe(existsSync('/.dockerenv'));

    resetConfig();
    process.env.MANGO_CONTAINER = '1';

    expect(loadConfig(TMP_TOML).environments.container).toBe(true);
  });

  // The `[cursor]` section went with the MangoStudio-owned Cursor provider. A
  // TOML key nothing reads must not look like it still works, and an unknown
  // section is ignored rather than rejected — so this asserts the ignoring, not
  // an error.
  test('ignores a leftover [cursor] section without failing to load', () => {
    writeFileSync(
      TMP_TOML,
      '[cursor]\nworkspace_dir = "/tmp/project"\nnode_path = "/opt/node22/bin/node"\n'
    );

    const cfg = loadConfig(TMP_TOML);

    expect(cfg).not.toHaveProperty('cursor');
    expect(cfg.configFilePath).toBe(TMP_TOML);
  });

  test('loads unsafe secret-store fallback directory from config.toml', () => {
    writeFileSync(
      TMP_TOML,
      '[secret_store]\nunsafe_file_fallback_dir = "./tmp/test-secret-store"\n'
    );

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.secretStore.unsafeFileFallbackDir).toBe(
      resolve(import.meta.dir, '../../../../../tmp/test-secret-store')
    );
  });

  test('MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR overrides config.toml', () => {
    writeFileSync(TMP_TOML, '[secret_store]\nunsafe_file_fallback_dir = "/tmp/from-toml"\n');
    process.env.MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR = '/tmp/from-env';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.secretStore.unsafeFileFallbackDir).toBe('/tmp/from-env');
  });

  test('defaults library backup settings under ~/.mango', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.library.backupDir).toBe(join(process.env.HOME ?? '', '.mango', 'library-backups'));
    expect(cfg.library.backupRetentionCount).toBe(10);
  });

  test('loads library backup settings from config.toml', () => {
    writeFileSync(
      TMP_TOML,
      '[library]\nbackup_dir = "/tmp/library-backups"\nbackup_retention_count = 7\nbackup_retention_bytes = 2048\n'
    );

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.library).toEqual({
      backupDir: '/tmp/library-backups',
      backupRetentionCount: 7,
      backupRetentionBytes: 2048,
    });
  });

  test('MANGO_LIBRARY backup env vars override config.toml', () => {
    writeFileSync(
      TMP_TOML,
      '[library]\nbackup_dir = "/tmp/from-toml"\nbackup_retention_count = 7\n'
    );
    process.env.MANGO_LIBRARY_BACKUP_DIR = '/tmp/from-env';
    process.env.MANGO_LIBRARY_BACKUP_RETENTION_COUNT = '3';
    process.env.MANGO_LIBRARY_BACKUP_RETENTION_BYTES = '4096';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.library).toEqual({
      backupDir: '/tmp/from-env',
      backupRetentionCount: 3,
      backupRetentionBytes: 4096,
    });
  });

  test('ignores invalid library backup retention overrides', () => {
    writeFileSync(TMP_TOML, '[library]\nbackup_retention_count = 7\n');
    process.env.MANGO_LIBRARY_BACKUP_RETENTION_COUNT = '0';
    process.env.MANGO_LIBRARY_BACKUP_RETENTION_BYTES = '-1';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.library.backupRetentionCount).toBe(7);
    expect(cfg.library.backupRetentionBytes).toBe(512 * 1024 * 1024);
  });

  test('defaults the checkpoint file limit to 128 MiB', () => {
    writeFileSync(TMP_TOML, '');

    expect(loadConfig(TMP_TOML).checkpoints.maxFileBytes).toBe(128 * 1024 * 1024);
  });

  test('loads the checkpoint file limit from config.toml', () => {
    writeFileSync(TMP_TOML, '[checkpoints]\nmax_file_bytes = 4096\n');

    expect(loadConfig(TMP_TOML).checkpoints.maxFileBytes).toBe(4096);
  });

  test('MANGO_CHECKPOINTS_MAX_FILE_BYTES overrides config.toml', () => {
    writeFileSync(TMP_TOML, '[checkpoints]\nmax_file_bytes = 4096\n');
    process.env.MANGO_CHECKPOINTS_MAX_FILE_BYTES = '8192';

    expect(loadConfig(TMP_TOML).checkpoints.maxFileBytes).toBe(8192);
  });

  test('ignores an invalid checkpoint file limit', () => {
    writeFileSync(TMP_TOML, '[checkpoints]\nmax_file_bytes = -5\n');
    process.env.MANGO_CHECKPOINTS_MAX_FILE_BYTES = 'lots';

    expect(loadConfig(TMP_TOML).checkpoints.maxFileBytes).toBe(128 * 1024 * 1024);
  });

  test.each([
    ['loadConfigForTest', () => loadConfigForTest()],
    ['the test-runtime fallback of loadConfig', () => loadConfig()],
  ])('keeps every writable directory of %s inside the managed test sandbox', (_name, load) => {
    const cfg = load();

    expect({
      uploads: cfg.uploads.dir,
      images: cfg.images.dir,
      toolImages: cfg.toolImages.dir,
      agents: cfg.agents.dir,
      skills: cfg.skills.dir,
      libraryBackups: cfg.library.backupDir,
      checkpoints: cfg.checkpoints.dir,
    }).toEqual({
      uploads: join(TEST_MANAGED_CONFIG_DIR, 'uploads'),
      images: join(TEST_MANAGED_CONFIG_DIR, 'images'),
      toolImages: join(TEST_MANAGED_CONFIG_DIR, 'tool-images'),
      agents: join(TEST_MANAGED_CONFIG_DIR, 'agents'),
      skills: join(TEST_MANAGED_CONFIG_DIR, 'skills'),
      libraryBackups: join(TEST_MANAGED_CONFIG_DIR, 'library-backups'),
      checkpoints: join(TEST_MANAGED_CONFIG_DIR, 'checkpoints'),
    });
  });

  test('keeps a directory a test names itself', () => {
    const cfg = loadConfigForTest({ uploads: { dir: '/tmp/own-uploads' } });

    expect(cfg.uploads.dir).toBe('/tmp/own-uploads');
  });

  test('gives each loaded config its own copy of the defaults', () => {
    loadConfigForTest().server.allowedOrigins.push('https://leaked.example');

    expect(loadConfigForTest().server.allowedOrigins).toEqual([]);
  });

  test('defaults [terminal] to enabled with the documented limits', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.terminal).toEqual({
      enabled: true,
      idleTimeoutMinutes: 30,
      maxSessionsPerUser: 8,
      scrollbackKib: 256,
    });
  });

  test('loads [terminal] from config.toml', () => {
    writeFileSync(
      TMP_TOML,
      '[terminal]\nenabled = false\nidle_timeout_minutes = 5\nmax_sessions_per_user = 2\nscrollback_kib = 64\n'
    );

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.terminal).toEqual({
      enabled: false,
      idleTimeoutMinutes: 5,
      maxSessionsPerUser: 2,
      scrollbackKib: 64,
    });
  });

  test('MANGO_TERMINAL env vars override config.toml', () => {
    writeFileSync(TMP_TOML, '[terminal]\nenabled = false\nmax_sessions_per_user = 2\n');
    process.env.MANGO_TERMINAL_ENABLED = 'true';
    process.env.MANGO_TERMINAL_IDLE_TIMEOUT_MINUTES = '15';
    process.env.MANGO_TERMINAL_MAX_SESSIONS_PER_USER = '4';
    process.env.MANGO_TERMINAL_SCROLLBACK_KIB = '128';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.terminal).toEqual({
      enabled: true,
      idleTimeoutMinutes: 15,
      maxSessionsPerUser: 4,
      scrollbackKib: 128,
    });
  });

  test('ignores invalid terminal limit overrides', () => {
    writeFileSync(TMP_TOML, '[terminal]\nmax_sessions_per_user = 6\n');
    process.env.MANGO_TERMINAL_MAX_SESSIONS_PER_USER = '0';
    process.env.MANGO_TERMINAL_IDLE_TIMEOUT_MINUTES = '-5';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.terminal.maxSessionsPerUser).toBe(6);
    expect(cfg.terminal.idleTimeoutMinutes).toBe(30);
  });

  test('ignores a scrollback_kib above the runtime ring buffer ceiling', () => {
    writeFileSync(TMP_TOML, '[terminal]\nscrollback_kib = 1024\n');
    process.env.MANGO_TERMINAL_SCROLLBACK_KIB = '2048';

    const cfg = loadConfig(TMP_TOML);

    // Above TERMINAL_SCROLLBACK_MAX_BYTES / 1024 (256): the runtime clamps to
    // it anyway, so accepting a bigger value here would silently no-op.
    expect(cfg.terminal.scrollbackKib).toBe(256);
  });

  test('loadConfigForTest applies terminal overrides', () => {
    const cfg = loadConfigForTest({
      terminal: {
        enabled: false,
        idleTimeoutMinutes: 30,
        maxSessionsPerUser: 1,
        scrollbackKib: 256,
      },
    });

    expect(cfg.terminal.enabled).toBe(false);
    expect(cfg.terminal.maxSessionsPerUser).toBe(1);
    // Untouched fields keep their defaults rather than being wiped by the partial merge.
    expect(cfg.terminal.idleTimeoutMinutes).toBe(30);
    expect(cfg.terminal.scrollbackKib).toBe(256);
  });
});

describe('parseBooleanFlag', () => {
  test('treats 1/true/yes/on (any case) as true', () => {
    for (const truthy of ['1', 'true', 'TRUE', 'Yes', 'on', ' on ']) {
      expect(parseBooleanFlag(truthy)).toBe(true);
    }
  });

  test('treats everything else as false', () => {
    for (const falsy of ['0', 'false', 'no', 'off', '', 'enabled', '2']) {
      expect(parseBooleanFlag(falsy)).toBe(false);
    }
  });
});

describe('corsOrigins: the server origin plus configured allowed origins', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    mkdirSync(TMP_DIR, { recursive: true });
    savedEnv = saveEnv();
    for (const k of WATCHED_ENV_KEYS) delete process.env[k];
    resetConfig();
  });

  afterEach(() => {
    resetConfig();
    restoreEnv(savedEnv);
    removeFixtureDirSync({ role: 'config-precedence', path: TMP_DIR });
  });

  test('server localhost origin is included by default', () => {
    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    // Default server port is 3001
    expect(cfg.corsOrigins).toContain('http://localhost:3001');
    expect(cfg.corsOrigins).toContain('http://127.0.0.1:3001');
  });

  test('server origin reflects custom port from config.toml', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 8080\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.corsOrigins).toContain('http://localhost:8080');
    expect(cfg.corsOrigins).toContain('http://127.0.0.1:8080');
  });

  // Simulates the runner scripts (run.sh / run.bat) launching the binary with
  // API_PORT set to a user-chosen port. The binary reads process.env, so
  // cfg.server.port is already the resolved port when computeDerived() runs.
  // corsOrigins must include that same port so same-origin requests are accepted.
  test('API_PORT env var (set by runner scripts) is reflected in corsOrigins', () => {
    process.env.API_PORT = '13077'; // value used by the smoke test runner

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.corsOrigins).toContain('http://localhost:13077');
    expect(cfg.corsOrigins).toContain('http://127.0.0.1:13077');
  });

  test('API_PORT overrides config.toml port and corsOrigins reflects the override', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 8080\n');
    process.env.API_PORT = '9999';

    const cfg = loadConfig(TMP_TOML);

    // env var wins over config.toml
    expect(cfg.corsOrigins).toContain('http://localhost:9999');
    expect(cfg.corsOrigins).not.toContain('http://localhost:8080');
  });

  test('custom server host is added when it differs from localhost', () => {
    writeFileSync(TMP_TOML, '[server]\nhost = "api.internal"\nport = 4000\n');

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.corsOrigins).toContain('http://api.internal:4000');
  });

  test('a configured allowed origin joins the defaults instead of replacing them', () => {
    writeFileSync(
      TMP_TOML,
      '[server]\nport = 3001\nallowedOrigins = ["https://studio.example.com"]\n'
    );

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.corsOrigins).toEqual([
      'http://localhost:3001',
      'http://127.0.0.1:3001',
      'https://studio.example.com',
    ]);
  });

  test('ALLOWED_ORIGINS takes a comma-separated list', () => {
    process.env.ALLOWED_ORIGINS = 'https://studio.example.com, http://192.168.1.10:4173';

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.server.allowedOrigins).toEqual([
      'https://studio.example.com',
      'http://192.168.1.10:4173',
    ]);
    expect(cfg.corsOrigins).toContain('https://studio.example.com');
    expect(cfg.corsOrigins).toContain('http://192.168.1.10:4173');
    // The server's own origins survive, so a local browser session still works.
    expect(cfg.corsOrigins).toContain('http://localhost:3001');
  });

  test('ALLOWED_ORIGINS tolerates padding and a trailing comma', () => {
    process.env.ALLOWED_ORIGINS = '  https://studio.example.com ,, ';

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.server.allowedOrigins).toEqual(['https://studio.example.com']);
  });

  test('ALLOWED_ORIGINS replaces the config.toml list rather than extending it', () => {
    writeFileSync(TMP_TOML, '[server]\nallowedOrigins = ["https://from-toml.example"]\n');
    process.env.ALLOWED_ORIGINS = 'https://from-env.example';

    const cfg = loadConfig(TMP_TOML);

    expect(cfg.corsOrigins).toContain('https://from-env.example');
    expect(cfg.corsOrigins).not.toContain('https://from-toml.example');
  });

  test('an allowed origin that repeats a default is not listed twice', () => {
    process.env.ALLOWED_ORIGINS = 'http://localhost:3001';

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(cfg.corsOrigins.filter((origin) => origin === 'http://localhost:3001')).toHaveLength(1);
  });

  test('ALLOWED_ORIGINS is forwarded to detached servers with the other config keys', () => {
    expect(RUNTIME_CONFIG_ENV_KEYS).toContain('ALLOWED_ORIGINS');
  });

  // Every gate compares the browser's Origin header by exact string, so an
  // entry that is merely close parses fine and then matches nothing. Rejecting
  // it at load is what turns a silent no-op into a startup failure.
  test.each([
    ['studio.example.com', 'is not a URL'],
    ['ftp://studio.example.com', 'must use http:// or https://'],
    ['https://studio.example.com/app', 'must be a bare scheme://host[:port] origin'],
    ['https://studio.example.com/', 'must be a bare scheme://host[:port] origin'],
    ['https://studio.example.com:443', 'must be a bare scheme://host[:port] origin'],
  ])('rejects the malformed allowed origin %p', (origin, expected) => {
    process.env.ALLOWED_ORIGINS = origin;

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(expected);
  });

  test('a malformed allowed origin fails as a CliError, not a plain Error', () => {
    process.env.ALLOWED_ORIGINS = 'studio.example.com';

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(CliError);
  });

  test('names the canonical form when an entry is close but not exact', () => {
    process.env.ALLOWED_ORIGINS = 'https://studio.example.com/';

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(
      'did you mean "https://studio.example.com"'
    );
  });

  test('a configured frontend port contributes no origin of its own', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 3001\n[frontend]\nport = 5173\n');

    const cfg = loadConfig(TMP_TOML);

    // The API serves the frontend, so the only origins are the server's own.
    expect(cfg.corsOrigins).toEqual(['http://localhost:3001', 'http://127.0.0.1:3001']);
  });
});

describe('auth.url validation', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    mkdirSync(TMP_DIR, { recursive: true });
    savedEnv = saveEnv();
    for (const k of WATCHED_ENV_KEYS) delete process.env[k];
    resetConfig();
  });

  afterEach(() => {
    resetConfig();
    restoreEnv(savedEnv);
    removeFixtureDirSync({ role: 'config-precedence', path: TMP_DIR });
  });

  // Better Auth reads the scheme (the `__Secure-` cookie prefix) and the host
  // (origin checks) out of this value without ever validating it, so a value
  // that is not an absolute URL fails as a login that never establishes a
  // session rather than as anything the operator can read.
  test.each([
    ['api.example.com', 'is not a URL'],
    // Parses: protocol `localhost:`, empty hostname. The shape a bare host:port
    // takes, and the one that would otherwise pass silently.
    ['localhost:3001', 'must use http:// or https:// and name a host'],
    ['ftp://api.example.com', 'must use http:// or https:// and name a host'],
  ])('rejects the malformed auth.url %p', (url, expected) => {
    process.env.BETTER_AUTH_URL = url;

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(expected);
  });

  test('a malformed auth.url fails as a CliError, not a plain Error', () => {
    process.env.BETTER_AUTH_URL = 'api.example.com';

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(CliError);
  });

  test.each([
    ['::', '::', 'http://localhost:3001'],
    ['[::]', '::', 'http://localhost:3001'],
    ['::1', '::1', 'http://[::1]:3001'],
    ['[::1]', '::1', 'http://[::1]:3001'],
    ['fd00::5', 'fd00::5', 'http://[fd00::5]:3001'],
  ])('derives a usable auth.url for API_HOST=%s', (apiHost, host, url) => {
    process.env.API_HOST = apiHost;

    const cfg = loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect([cfg.server.host, cfg.auth.url]).toEqual([host, url]);
    if (url.includes('[')) expect(cfg.corsOrigins).toContain(url);
  });

  // Better Auth takes a path here as its base path, while the hub serves sign-in
  // at /api/auth only: below any other path every sign-in answered 404.
  test.each([
    'https://example.com/mango',
    'https://example.com/mango/',
    'https://example.com/mango/api/auth',
  ])('refuses %p, a hub below a path', (url) => {
    process.env.BETTER_AUTH_URL = url;

    expect(() => loadConfig(join(TMP_DIR, 'nonexistent.toml'))).toThrow(
      'the hub cannot be served below one. Give it a host name of its own'
    );
  });

  test.each([
    'https://example.com/',
    'https://example.com/api/auth',
    'https://example.com/api/auth/',
  ])('accepts %p', (url) => {
    process.env.BETTER_AUTH_URL = url;

    expect(loadConfig(join(TMP_DIR, 'nonexistent.toml')).auth.url).toBe(url);
  });

  test('the derived default passes its own validation', () => {
    writeFileSync(TMP_TOML, '[server]\nhost = "0.0.0.0"\nport = 3001\n');

    expect(loadConfig(TMP_TOML).auth.url).toBe('http://localhost:3001');
  });
});

describe('frontend.port deprecation warning', () => {
  let savedEnv: Record<string, string | undefined>;
  let warnings: string[];
  let originalWarn: typeof console.warn;

  beforeEach(() => {
    mkdirSync(TMP_DIR, { recursive: true });
    savedEnv = saveEnv();
    for (const k of WATCHED_ENV_KEYS) delete process.env[k];
    resetConfig();
    // The latch is process-wide, so another test file may already have tripped it.
    resetFrontendPortDeprecationWarning();
    warnings = [];
    originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
  });

  afterEach(() => {
    console.warn = originalWarn;
    resetConfig();
    resetFrontendPortDeprecationWarning();
    restoreEnv(savedEnv);
    removeFixtureDirSync({ role: 'config-precedence', path: TMP_DIR });
  });

  function deprecationWarnings(): string[] {
    return warnings.filter((line) => line.includes('[frontend] settings are deprecated'));
  }

  test('warns once per process when config.toml sets frontend.port', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 3001\n[frontend]\nport = 5173\n');

    loadConfig(TMP_TOML);
    loadConfig(TMP_TOML);

    expect(deprecationWarnings()).toEqual([
      '[config] The [frontend] settings are deprecated and ignored; the frontend is served by ' +
        'the API on 3001. To allow a frontend served from another origin, set ' +
        'server.allowedOrigins (or ALLOWED_ORIGINS).',
    ]);
  });

  test('warns when config.toml sets only frontend.host', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 3001\n[frontend]\nhost = "myapp.example.com"\n');

    loadConfig(TMP_TOML);

    expect(deprecationWarnings()).toHaveLength(1);
  });

  test('warns when FRONTEND_PORT is set in the environment', () => {
    process.env.FRONTEND_PORT = '5173';

    loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(deprecationWarnings()).toHaveLength(1);
  });

  test('reports the resolved server port, not the deprecated one', () => {
    process.env.FRONTEND_PORT = '5173';
    process.env.API_PORT = '13077';

    loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(deprecationWarnings()[0]).toContain('served by the API on 13077.');
  });

  test('stays silent when neither source sets it', () => {
    writeFileSync(TMP_TOML, '[server]\nport = 3001\n');

    loadConfig(TMP_TOML);
    loadConfig(join(TMP_DIR, 'nonexistent.toml'));

    expect(deprecationWarnings()).toEqual([]);
  });
});
