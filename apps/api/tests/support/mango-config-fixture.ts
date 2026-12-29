import type { MangoConfig } from '../../src/lib/config';

/**
 * A complete `MangoConfig` whose paths all sit under `/data`, for code that takes the config as an
 * argument. `overrides` replaces whole sections. Code that calls `getConfig()` needs
 * `loadConfigForTest` instead, which installs the process-wide config.
 *
 * @example
 * makeMangoConfig({ database: { path: dbPath } });
 */
export function makeMangoConfig(overrides: Partial<MangoConfig> = {}): MangoConfig {
  return {
    server: { host: 'localhost', port: 3001, publicUrl: '', allowedOrigins: [] },
    frontend: { host: 'localhost', port: 5173 },
    database: { path: '/data/db.sqlite' },
    uploads: { dir: '/data/uploads' },
    images: { dir: '/data/images' },
    toolImages: { dir: '/data/tool-images' },
    agents: { dir: '/data/agents' },
    skills: { dir: '/data/skills' },
    library: {
      backupDir: '/data/library-backups',
      backupRetentionCount: 10,
      backupRetentionBytes: 1024,
    },
    checkpoints: { dir: '/data/checkpoints', maxFileBytes: 1024 },
    auth: { secret: 'x'.repeat(32), url: 'http://localhost:3001' },
    security: { trustProxy: false, allowDirectLoopback: true, allowSignUp: false },
    updates: { check: true, channel: null },
    environments: {
      ltsRefresh: false,
      installsEnabled: false,
      container: false,
      wslExecutable: '',
    },
    terminal: { enabled: true, idleTimeoutMinutes: 30, maxSessionsPerUser: 8, scrollbackKib: 256 },
    chatgpt: { authBaseUrl: 'https://auth.openai.com', apiBaseUrl: 'https://api.openai.com' },
    secretStore: { unsafeFileFallbackDir: '' },
    corsOrigins: [],
    configFilePath: '/data/config.toml',
    configWarnings: [],
    ...overrides,
  };
}
