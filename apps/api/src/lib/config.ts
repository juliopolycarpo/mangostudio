/**
 * Centralized configuration loader for MangoStudio.
 *
 * Resolution hierarchy (highest priority wins):
 * 1. process.env           (shell environment — works in both dev and standalone binary)
 * 2. .env next to config.toml (if it exists, overrides matching config.toml keys)
 * 3. config.toml           (~/.mango/config.toml in dev and standalone)
 * 4. Process-only MANGOSTUDIO_DEFAULT_API_HOST fallback (host only)
 * 5. Hardcoded defaults
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { isTomlTable } from '@mangostudio/shared/library/machine';
import { SNAPSHOT_DEFAULT_MAX_BYTES } from '@mangostudio/shared/runtime-contract';
import { parseRuntimeEnvContent, parseRuntimeEnvFile } from '@mangostudio/shared/runtime-env';
import { TERMINAL_SCROLLBACK_MAX_BYTES } from '@mangostudio/shared/terminal';
import type { UpdateChannel } from '@mangostudio/shared/updates';

import { CliError } from '../cli/errors';
import { browserHost, formatHostForUrl, withoutIpv6Brackets } from './ip-address';
import { isStandaloneExecutable } from './standalone-executable';
import { describeTomlError, parseTomlDocument } from './toml';

/** `terminal.scrollback_kib` is threaded to the runtime as bytes; it cannot ask for more than the ring buffer holds. */
const TERMINAL_SCROLLBACK_KIB_MAX = TERMINAL_SCROLLBACK_MAX_BYTES / 1024;

/**
 * Absolute path to the monorepo root, derived from this file's location.
 * config.ts lives at apps/api/src/lib/ → 4 levels up is the repo root.
 * In a compiled binary this is the filesystem root.
 */
const MONOREPO_ROOT = join(import.meta.dir, '../../../..');

export interface PathResolution {
  /** The folder of config.toml, which the standalone binary resolves relative paths against. */
  readonly configDir: string;
  readonly standalone: boolean;
  readonly sourceRoot?: string;
  readonly homeDir?: string;
  readonly exists?: (path: string) => boolean;
}

export interface ResolvedPath {
  readonly path: string;
  /** Where the value points now, set when `path` is still the old location. */
  readonly replaces?: string;
}

/**
 * Resolves a configured path. `~` is the home folder. A relative path is relative to the folder
 * of config.toml in the standalone binary, and to the monorepo root from source, so that it does
 * not depend on the CWD of the process.
 *
 * Earlier versions joined every such value to the monorepo root, which is `/` in the binary, and
 * did not expand `~`. A hub whose data is still there keeps it, rather than starting on an empty
 * database or folder.
 *
 * @example
 * resolveUserPath('~/db.sqlite', { configDir: '/home/me/.mango', standalone: true });
 */
export function resolveUserPath(userPath: string, options: PathResolution): ResolvedPath {
  const { sourceRoot = MONOREPO_ROOT, homeDir = homedir(), exists = existsSync } = options;
  const expanded = userPath.replace(/^~(?=$|[/\\])/, () => homeDir);
  const intended = isAbsolute(expanded)
    ? expanded
    : resolve(options.standalone ? options.configDir : sourceRoot, expanded);
  const old = isAbsolute(userPath) ? userPath : join(sourceRoot, userPath);
  if (intended !== old && !exists(intended) && exists(old)) {
    return { path: old, replaces: intended };
  }
  return { path: intended };
}

export interface MangoConfig {
  server: {
    host: string;
    port: number;
    /**
     * How a peer outside this process reaches the hub, which is a different
     * question from how the hub binds: `host`/`port` can be `0.0.0.0:3001`
     * behind a proxy terminating TLS on a public name. Empty means unset —
     * nothing derives it from a request header, which the caller controls.
     */
    publicUrl: string;
    /**
     * Extra browser origins allowed to call this API, for the split deployment
     * the `MANGO_API_URL` build-time override exists for: the frontend bundle is
     * served from one origin and this API answers on another. Added to the
     * server's own origins rather than replacing them, so a same-origin install
     * keeps working. Empty means same-origin only.
     */
    allowedOrigins: string[];
  };
  /**
   * @deprecated The API serves the frontend itself, so there is no second
   * origin to allow. Still parsed so an existing config.toml keeps booting,
   * but nothing reads these values.
   */
  frontend: {
    host: string;
    port: number;
  };
  database: {
    path: string;
  };
  uploads: {
    dir: string;
  };
  images: {
    dir: string;
  };
  /** Avatar images the user uploaded or asked us to cache, one dir per user. */
  toolImages: {
    dir: string;
  };
  agents: {
    dir: string;
  };
  skills: {
    dir: string;
  };
  library: {
    /** Recoverable copies created before library resources are overwritten. */
    backupDir: string;
    /** Maximum number of apply backup sets retained on disk. */
    backupRetentionCount: number;
    /**
     * Total byte budget for retained backup sets. Skill directories can be
     * large, so a count alone lets backups become a mystery disk consumer.
     */
    backupRetentionBytes: number;
  };
  checkpoints: {
    dir: string;
    /**
     * Largest file a file mutation may checkpoint. A mutation of a bigger file
     * is refused before it changes anything, so no edit lands that undo could
     * not reverse. The runtime clamps it to its own hard ceiling (1 GiB).
     */
    maxFileBytes: number;
  };
  auth: {
    secret: string;
    url: string;
  };
  security: {
    /**
     * Take the caller's address from the last `X-Forwarded-For` entry, for every
     * rate limit and for the local-surface guard. Enable ONLY behind a reverse
     * proxy that writes that entry (e.g. nginx, a load balancer, Docker behind a
     * proxy); otherwise clients can spoof it.
     */
    trustProxy: boolean;
    /**
     * Whether a request that reaches this hub on loopback still counts as local
     * when `trustProxy` is on and no `X-Forwarded-For` hop arrived.
     *
     * Only read behind a trusted proxy, and only when that proxy appended
     * nothing. Left on, the socket peer answers as it always has — which keeps
     * the machine page working for a browser that talks to the hub directly,
     * bypassing the proxy. Turn it off when the proxy in front of this hub does
     * not set `X-Forwarded-For`: there the loopback peer is the proxy itself,
     * and every remote browser would otherwise pass a check that is supposed to
     * mean "at this machine's keyboard".
     */
    allowDirectLoopback: boolean;
    /**
     * Whether anyone who reaches the hub may create an account once it has one.
     * The first account can always be created. Off by default, because an account
     * can run commands on the hub's machine.
     */
    allowSignUp: boolean;
  };
  updates: {
    /** Whether the hub checks the release host for a newer build. */
    check: boolean;
    /**
     * Force a channel instead of the one this build came from. Null means
     * "this build's own channel" — resolved with `versionChannel(getVersion())`
     * at the point of use, never here.
     */
    channel: UpdateChannel | null;
  };
  environments: {
    /** Opt in to refreshing Node release metadata from nodejs.org. */
    ltsRefresh: boolean;
    /** Permit guarded local runtime and agent CLI installation. */
    installsEnabled: boolean;
    /**
     * True when the API runs inside a container. Derived from `/.dockerenv` and
     * forced on by `MANGO_CONTAINER`. Installs are refused here because they are
     * discarded on restart and mutate an image the user did not build.
     */
    container: boolean;
    /**
     * Overrides which `wsl.exe` the hub spawns (`MANGO_WSL_EXE`). Used verbatim,
     * with no existence check, so a bad value fails loudly on spawn rather than
     * silently falling back to auto-detection. Empty means auto-detect.
     */
    wslExecutable: string;
  };
  terminal: {
    /** Master switch for opening live terminal sessions on any environment. */
    enabled: boolean;
    /** A session with no attached viewer this long is closed by the idle reaper. */
    idleTimeoutMinutes: number;
    /** Running sessions one user may hold at once, across every environment. */
    maxSessionsPerUser: number;
    /** Bytes of output the runtime keeps per session for `terminal.attach` replay. */
    scrollbackKib: number;
  };
  /** The server's own origins plus every `server.allowedOrigins` entry. */
  corsOrigins: string[];
  /** Path to the config.toml that was loaded (for TOML-based services). */
  configFilePath: string;
  /** What was wrong but did not stop the load, for the start output and `doctor`. */
  configWarnings: string[];
  chatgpt: {
    /** ChatGPT OAuth issuer base URL. Override only for tests/debugging. */
    authBaseUrl: string;
    /** ChatGPT API base URL. Override only for tests/debugging. */
    apiBaseUrl: string;
  };
  secretStore: {
    /**
     * Unsafe plaintext secret-store directory for automated smoke tests.
     * When set, this replaces the native Bun.secrets backend.
     */
    unsafeFileFallbackDir: string;
  };
}

const DEFAULT_CONFIG: Omit<MangoConfig, 'corsOrigins' | 'configFilePath' | 'configWarnings'> = {
  server: { host: 'localhost', port: 3001, publicUrl: '', allowedOrigins: [] },
  frontend: { host: 'localhost', port: 5173 },
  database: { path: '' },
  uploads: { dir: '' },
  images: { dir: '' },
  toolImages: { dir: '' },
  agents: { dir: '' },
  skills: { dir: '' },
  library: { backupDir: '', backupRetentionCount: 10, backupRetentionBytes: 512 * 1024 * 1024 },
  checkpoints: { dir: '', maxFileBytes: SNAPSHOT_DEFAULT_MAX_BYTES },
  auth: { secret: '', url: '' },
  security: { trustProxy: false, allowDirectLoopback: true, allowSignUp: false },
  updates: { check: true, channel: null },
  environments: { ltsRefresh: false, installsEnabled: false, container: false, wslExecutable: '' },
  terminal: { enabled: true, idleTimeoutMinutes: 30, maxSessionsPerUser: 8, scrollbackKib: 256 },
  chatgpt: {
    authBaseUrl: 'https://auth.openai.com',
    apiBaseUrl: 'https://chatgpt.com/backend-api/codex',
  },
  secretStore: { unsafeFileFallbackDir: '' },
};

export const AUTH_SECRET_MIN_LENGTH = 32;

/**
 * The auth secret `.mango/config.toml.example` and `.mango/.env.example` carried
 * until it was removed. It is long enough to pass the length check, and hubs set
 * up by copying those files still have it.
 */
export const PUBLISHED_EXAMPLE_AUTH_SECRET = 'your-secret-key-here-min-32-chars';

/**
 * Parses a boolean-ish env/TOML string. Accepts `1`, `true`, `yes`, `on`
 * (case-insensitive) as true; everything else is false.
 * // Usage: parseBooleanFlag('true') // → true
 */
export function parseBooleanFlag(value: string): boolean {
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * A positive safe integer within an optional ceiling, or `undefined` for
 * anything else — so a caller can fall back to the default with `??` instead of
 * restating the guard.
 *
 * Deliberately number-only: TOML has real types, so a quoted `"30"` there is a
 * config error rather than a value to coerce. Env callers pass `Number(v)`
 * themselves, which is the one place a string is expected. Sharing the guard is
 * what keeps an env var and its TOML twin from validating differently.
 *
 * // Usage: readPositiveInteger(64, 1024) // → 64
 */
export function readPositiveInteger(value: unknown, max?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  if (max !== undefined && value > max) return undefined;
  return value;
}

/**
 * Trims an origin list and drops the empty entries a trailing comma or a blank
 * TOML string leaves behind. Nothing else is filtered: a malformed entry is
 * kept so `computeDerived` can reject it out loud, rather than the value
 * disappearing somewhere between the config file and the CORS gate.
 */
function normalizeOriginList(entries: string[]): string[] {
  return entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/**
 * Splits the comma-separated `ALLOWED_ORIGINS` list.
 * // Usage: parseOriginList('https://a.example, https://b.example:8443')
 */
function parseOriginList(value: string): string[] {
  return normalizeOriginList(value.split(','));
}

/** Maps .env keys to config paths for override resolution. */
const ENV_KEY_MAP: Record<string, (cfg: MangoConfig, value: string) => void> = {
  API_PORT: (cfg, v) => {
    cfg.server.port = Number(v) || cfg.server.port;
  },
  API_HOST: (cfg, v) => {
    cfg.server.host = v;
  },
  PUBLIC_URL: (cfg, v) => {
    cfg.server.publicUrl = v;
  },
  ALLOWED_ORIGINS: (cfg, v) => {
    cfg.server.allowedOrigins = parseOriginList(v);
  },
  // Deprecated and ignored; still parsed so an existing .env keeps booting.
  FRONTEND_PORT: (cfg, v) => {
    cfg.frontend.port = Number(v) || cfg.frontend.port;
  },
  DATABASE_PATH: (cfg, v) => {
    cfg.database.path = v;
  },
  UPLOADS_DIR: (cfg, v) => {
    cfg.uploads.dir = v;
  },
  IMAGES_DIR: (cfg, v) => {
    cfg.images.dir = v;
  },
  TOOL_IMAGES_DIR: (cfg, v) => {
    cfg.toolImages.dir = v;
  },
  AGENTS_DIR: (cfg, v) => {
    cfg.agents.dir = v;
  },
  SKILLS_DIR: (cfg, v) => {
    cfg.skills.dir = v;
  },
  CHECKPOINTS_DIR: (cfg, v) => {
    cfg.checkpoints.dir = v;
  },
  MANGO_CHECKPOINTS_MAX_FILE_BYTES: (cfg, v) => {
    cfg.checkpoints.maxFileBytes = readPositiveInteger(Number(v)) ?? cfg.checkpoints.maxFileBytes;
  },
  BETTER_AUTH_SECRET: (cfg, v) => {
    cfg.auth.secret = v;
  },
  BETTER_AUTH_URL: (cfg, v) => {
    cfg.auth.url = v;
  },
  TRUST_PROXY: (cfg, v) => {
    cfg.security.trustProxy = parseBooleanFlag(v);
  },
  ALLOW_DIRECT_LOOPBACK: (cfg, v) => {
    cfg.security.allowDirectLoopback = parseBooleanFlag(v);
  },
  ALLOW_SIGN_UP: (cfg, v) => {
    cfg.security.allowSignUp = parseBooleanFlag(v);
  },
  MANGO_UPDATES_CHECK: (cfg, v) => {
    cfg.updates.check = parseBooleanFlag(v);
  },
  MANGO_UPDATES_CHANNEL: (cfg, v) => {
    assertValidUpdatesChannel('MANGO_UPDATES_CHANNEL', v);
    cfg.updates.channel = v;
  },
  MANGO_ENV_LTS_REFRESH: (cfg, v) => {
    cfg.environments.ltsRefresh = parseBooleanFlag(v);
  },
  MANGO_ENV_INSTALLS_ENABLED: (cfg, v) => {
    cfg.environments.installsEnabled = parseBooleanFlag(v);
  },
  // Only ever forces container mode on. A container the runtime detects must
  // not become invisible because an env file says otherwise.
  MANGO_CONTAINER: (cfg, v) => {
    cfg.environments.container = cfg.environments.container || parseBooleanFlag(v);
  },
  MANGO_WSL_EXE: (cfg, v) => {
    cfg.environments.wslExecutable = v;
  },
  MANGO_CHATGPT_AUTH_BASE_URL: (cfg, v) => {
    cfg.chatgpt.authBaseUrl = v;
  },
  MANGO_CHATGPT_BASE_URL: (cfg, v) => {
    cfg.chatgpt.apiBaseUrl = v;
  },
  MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR: (cfg, v) => {
    cfg.secretStore.unsafeFileFallbackDir = v;
  },
  MANGO_LIBRARY_BACKUP_DIR: (cfg, v) => {
    cfg.library.backupDir = v;
  },
  MANGO_LIBRARY_BACKUP_RETENTION_COUNT: (cfg, v) => {
    cfg.library.backupRetentionCount =
      readPositiveInteger(Number(v)) ?? cfg.library.backupRetentionCount;
  },
  MANGO_LIBRARY_BACKUP_RETENTION_BYTES: (cfg, v) => {
    cfg.library.backupRetentionBytes =
      readPositiveInteger(Number(v)) ?? cfg.library.backupRetentionBytes;
  },
  MANGO_TERMINAL_ENABLED: (cfg, v) => {
    cfg.terminal.enabled = parseBooleanFlag(v);
  },
  MANGO_TERMINAL_IDLE_TIMEOUT_MINUTES: (cfg, v) => {
    cfg.terminal.idleTimeoutMinutes =
      readPositiveInteger(Number(v)) ?? cfg.terminal.idleTimeoutMinutes;
  },
  MANGO_TERMINAL_MAX_SESSIONS_PER_USER: (cfg, v) => {
    cfg.terminal.maxSessionsPerUser =
      readPositiveInteger(Number(v)) ?? cfg.terminal.maxSessionsPerUser;
  },
  MANGO_TERMINAL_SCROLLBACK_KIB: (cfg, v) => {
    cfg.terminal.scrollbackKib =
      readPositiveInteger(Number(v), TERMINAL_SCROLLBACK_KIB_MAX) ?? cfg.terminal.scrollbackKib;
  },
};

/**
 * Env var names that carry runtime configuration, including image defaults.
 * Exported so the detached-spawn allowlist can forward exactly these without a
 * hand-maintained copy that drifts when a new key is added here.
 * // Usage: RUNTIME_CONFIG_ENV_KEYS
 */
export const RUNTIME_CONFIG_ENV_KEYS: readonly string[] = [
  ...Object.keys(ENV_KEY_MAP),
  'MANGOSTUDIO_DEFAULT_API_HOST',
];

/**
 * Returns the user-level MangoStudio directory (~/.mango).
 * Used for user config, secrets, and runtime data across dev and standalone modes.
 */
// Usage: getHomeMangoDir() // → "/home/user/.mango"
export function getHomeMangoDir(): string {
  return join(homedir(), '.mango');
}

/**
 * The `~/.mango` a runtime this hub spawns will use.
 *
 * Runtime children inherit this process's environment and read `MANGO_HOME` as
 * their own home, so a hub that ignored it would report on a directory nothing
 * writes to — `mango doctor` would describe slots while the runtime beside it
 * used others. Only the runtime home follows the variable; the database, logs,
 * and config.toml stay at {@link getHomeMangoDir}, because moving those is a
 * different decision and nobody has asked for it.
 */
// Usage: getRuntimeHomeMangoDir() // → "/home/user/.mango"
export function getRuntimeHomeMangoDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MANGO_HOME?.trim();
  return override && override.length > 0 ? override : getHomeMangoDir();
}

/**
 * Explicit override for the runtime binary Local and stdio launches spawn.
 *
 * Takes priority over every other source `resolveRuntimeLaunchCommand` tries —
 * a stdio environment's `binaryPath`, the sibling binary next to a standalone
 * install, and a source checkout's newest cargo build — because naming a
 * specific build is what someone reaches for when none of those is the binary
 * they mean to run.
 */
// Usage: getRuntimeBinaryOverride() // → "/opt/mangostudio/mangostudio-runtime"
export function getRuntimeBinaryOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.MANGOSTUDIO_RUNTIME_BINARY?.trim();
  return override && override.length > 0 ? override : undefined;
}

/**
 * Cargo's build output directory (`CARGO_TARGET_DIR`), when the developer
 * moved it. A source checkout's hub looks for its runtime build there instead
 * of `<checkout>/target`, the same place `cargo build` and `build:runtime`
 * write to.
 */
// Usage: getCargoTargetDir() // → "/tmp/shared-target"
export function getCargoTargetDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.CARGO_TARGET_DIR?.trim();
  return dir && dir.length > 0 ? dir : undefined;
}

/**
 * The token for `api.github.com` lookups, read the way `install.sh` and
 * `install.ps1` read it: `GITHUB_TOKEN`, else `GH_TOKEN`, with an empty value
 * counting as unset (CI systems export an empty `GITHUB_TOKEN` when no secret
 * is wired). A value holding whitespace or control characters is dropped, so
 * the request goes out anonymous instead of failing to build its header; the
 * value is never echoed.
 */
// Usage: getGithubApiToken({ GITHUB_TOKEN: 'ghp_x' }) // → "ghp_x"
export function getGithubApiToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused.
  return token && !/[\s\u0000-\u001f\u007f]/.test(token) ? token : undefined;
}

/** What a build reports when no release stamped a version into it. */
const DEVELOPMENT_VERSION = 'dev';

/**
 * Build version embedded at compile time via process.env.VERSION, or "dev" when
 * running from source. Centralized here so the server state file and `doctor`
 * report the same value. // Usage: getVersion() // → "1.2.3"
 */
export function getVersion(): string {
  return process.env.VERSION || DEVELOPMENT_VERSION;
}

/**
 * True for a build that no release produced. Anything that would go looking for
 * this version's release assets has to ask first: there is no `vdev` tag and
 * there never will be. // Usage: isDevelopmentVersion(getVersion())
 */
export function isDevelopmentVersion(version: string): boolean {
  return version === DEVELOPMENT_VERSION;
}

/**
 * Returns why a Better Auth secret is unusable, or null when it is safe to use.
 * // Usage: getAuthSecretValidationMessage(process.env.BETTER_AUTH_SECRET ?? '')
 */
export function getAuthSecretValidationMessage(secret: string): string | null {
  const trimmed = secret.trim();
  if (!trimmed) {
    return `BETTER_AUTH_SECRET is required and must be at least ${AUTH_SECRET_MIN_LENGTH} characters.`;
  }
  if (trimmed === PUBLISHED_EXAMPLE_AUTH_SECRET) {
    return (
      'BETTER_AUTH_SECRET is the placeholder from the MangoStudio example config, which everyone can read. ' +
      'Replace it with a random value of your own, such as the output of `openssl rand -base64 32`, ' +
      'or delete it and run mangostudio serve in a terminal to generate one. Everyone then has to sign in again.'
    );
  }
  if (trimmed.length < AUTH_SECRET_MIN_LENGTH) {
    return `BETTER_AUTH_SECRET must be at least ${AUTH_SECRET_MIN_LENGTH} characters.`;
  }
  return null;
}

/**
 * Returns why an allowed-origin entry is unusable, or null when it is safe.
 *
 * Every gate that reads `corsOrigins` compares the browser's `Origin` header by
 * exact string, so a near-miss — a trailing slash, a path, an explicit default
 * port, an uppercase host — parses cleanly and then matches nothing. The entry
 * has to be a canonical origin or be rejected out loud.
 * // Usage: getAllowedOriginValidationMessage('https://studio.example.com')
 */
function getAllowedOriginValidationMessage(origin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return `"${origin}" is not a URL`;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `"${origin}" must use http:// or https://`;
  }
  if (parsed.origin !== origin) {
    return `"${origin}" must be a bare scheme://host[:port] origin (did you mean "${parsed.origin}"?)`;
  }
  return null;
}

/**
 * Fails immediately on an unrecognized `[updates] channel` / `MANGO_UPDATES_CHANNEL`
 * value, naming what was received and the two it must be one of. Without
 * this, both call sites below silently kept the build's own channel instead
 * — an operator who mistypes "cannary" would see no error at all, just an
 * update behavior that never matches the config they wrote.
 */
function assertValidUpdatesChannel(
  source: string,
  value: unknown
): asserts value is 'stable' | 'canary' {
  if (value === 'stable' || value === 'canary') return;
  throw new CliError(
    `Invalid updates.channel (${source}): "${String(value)}" is not a channel. ` +
      'It must be "stable" or "canary".'
  );
}

/** Fails before the server binds with an origin no browser request can match. */
function assertValidAllowedOrigins(origins: string[]): void {
  const messages = origins
    .map((origin) => getAllowedOriginValidationMessage(origin))
    .filter((message): message is string => message !== null);
  if (messages.length === 0) return;

  throw new CliError(
    `Invalid server.allowedOrigins (ALLOWED_ORIGINS): ${messages.join('; ')}. ` +
      'Each entry must be a bare origin such as https://studio.example.com.'
  );
}

/**
 * Fails before the server binds with a `baseURL` Better Auth cannot reason about.
 *
 * Better Auth derives more than a link target from this value: the `__Secure-`
 * cookie prefix comes from whether it starts with `https://`, and it seeds the
 * origins a request is checked against. A value that is not an absolute URL
 * mis-derives both without ever throwing — `localhost:3001` parses, with
 * `localhost:` as its protocol and an empty hostname — so a login that silently
 * never establishes a session is the first symptom the operator sees.
 *
 * Only the parts Better Auth reads are checked. A path is one of them: Better Auth
 * takes it as its own base path, and the app, its assets and every API route are
 * served from the root, so `https://example.com/mango` answers 404 to every
 * sign-in. `/api/auth`, where the hub does serve sign-in, stays accepted.
 */
function assertValidAuthUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError(
      `Invalid auth.url (BETTER_AUTH_URL): "${url}" is not a URL. ` +
        'It must be an absolute URL such as https://studio.example.com.'
    );
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
    throw new CliError(
      `Invalid auth.url (BETTER_AUTH_URL): "${url}" must use http:// or https:// and name a host. ` +
        'It must be an absolute URL such as https://studio.example.com.'
    );
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path !== '' && path !== '/api/auth') {
    throw new CliError(
      `Invalid auth.url (BETTER_AUTH_URL): "${url}" has a path, and the hub cannot be served ` +
        'below one. Give it a host name of its own, such as https://studio.example.com.'
    );
  }
}

/** Fails before Better Auth can initialize with an unsafe secret. // Usage: assertValidAuthSecret(secret) */
export function assertValidAuthSecret(secret: string): void {
  const message = getAuthSecretValidationMessage(secret);
  if (message) {
    throw new Error(`${message} Set it to a unique random value before starting MangoStudio.`);
  }
}

/** Resolves the canonical user config.toml path. */
function resolveConfigTomlPath(): string {
  return join(getHomeMangoDir(), 'config.toml');
}

/** Returns the .env path paired with a config.toml path. // Usage: getConfigEnvFilePath('/home/me/.mango/config.toml') */
export function getConfigEnvFilePath(configFilePath = resolveConfigTomlPath()): string {
  return join(dirname(configFilePath), '.env');
}

// -- Connector secret env reload --

/**
 * Restricts which .env keys reloadSecretEnv may push into process.env to the
 * connector-secret shape `<PROVIDER>_API_KEY[_<NAME>]`. A malformed or hostile
 * .env line therefore cannot inject a runtime-sensitive variable such as PATH,
 * NODE_OPTIONS, or LD_PRELOAD into the running process.
 * // Usage: isReloadableSecretEnvKey('GEMINI_API_KEY_DEFAULT') // → true
 */
export function isReloadableSecretEnvKey(key: string): boolean {
  return /^[A-Z0-9]+_API_KEY(?:_[A-Z0-9_]+)?$/.test(key);
}

/** Keys reloadSecretEnv injected from the file, tracked so removed keys are dropped. */
let loadedSecretEnvKeys = new Set<string>();

/**
 * Syncs connector secrets from ~/.mango/.env into process.env so adding or removing
 * a key applies to the running server (foreground or detached) without a restart.
 * Only keys passing isReloadableSecretEnvKey are touched, and keys this function
 * previously loaded but the file no longer defines are removed.
 * // Usage: reloadSecretEnv()
 */
export function reloadSecretEnv(): void {
  const parsed = parseRuntimeEnvFile(getConfigEnvFilePath(getConfig().configFilePath));
  const next = new Set<string>();

  for (const [key, value] of Object.entries(parsed)) {
    if (!isReloadableSecretEnvKey(key)) continue;
    process.env[key] = value;
    next.add(key);
  }

  for (const key of loadedSecretEnvKeys) {
    if (!next.has(key)) delete process.env[key];
  }
  loadedSecretEnvKeys = next;
}

/** Clears the reload tracking set (for tests). */
export function resetSecretEnvTracking(): void {
  loadedSecretEnvKeys = new Set();
}

/** Whether this process already reported the frontend.port deprecation. */
let warnedFrontendPortDeprecated = false;

/**
 * Reports `frontend.host` / `frontend.port` / `FRONTEND_PORT` once per
 * process, and only when the user actually set one of them — the resolved
 * config cannot answer "was it set?", because the fields still carry their
 * Vite-era defaults.
 */
function warnFrontendPortDeprecated(serverPort: number): void {
  if (warnedFrontendPortDeprecated) return;
  warnedFrontendPortDeprecated = true;
  console.warn(
    `[config] The [frontend] settings are deprecated and ignored; the frontend is served by the API on ${serverPort}. ` +
      'To allow a frontend served from another origin, set server.allowedOrigins (or ALLOWED_ORIGINS).'
  );
}

/** Clears the once-per-process deprecation latch (for tests). */
export function resetFrontendPortDeprecationWarning(): void {
  warnedFrontendPortDeprecated = false;
}

/** Deep-clones the default config, so one loaded config never mutates the next. */
function cloneDefaults(): MangoConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    corsOrigins: [],
    configFilePath: '',
    configWarnings: [],
  };
}

interface ConfigKeyRule {
  /** The type the value must have, as the error names it. */
  readonly expected: string;
  /** A wrong type stops the load instead of leaving the default with a warning. */
  readonly refused: boolean;
  /** Applies the value, or returns false when it has the wrong type. */
  readonly apply: (cfg: MangoConfig, value: unknown) => boolean;
}

function keyRule<Value>(
  expected: string,
  accepts: (value: unknown) => value is Value,
  set: (cfg: MangoConfig, value: Value) => void
): ConfigKeyRule {
  return {
    expected,
    refused: false,
    apply: (cfg, value) => {
      if (!accepts(value)) return false;
      set(cfg, value);
      return true;
    },
  };
}

const isText = (value: unknown): value is string => typeof value === 'string';

const text = (set: (cfg: MangoConfig, value: string) => void) => keyRule('a string', isText, set);

const flag = (set: (cfg: MangoConfig, value: boolean) => void) =>
  keyRule('true or false', (value): value is boolean => typeof value === 'boolean', set);

const textList = (set: (cfg: MangoConfig, value: string[]) => void) =>
  keyRule(
    'a list of strings',
    (value): value is string[] => Array.isArray(value) && value.every(isText),
    set
  );

const count = (set: (cfg: MangoConfig, value: number) => void, max?: number) =>
  keyRule(
    max === undefined ? 'a positive integer' : `a positive integer up to ${max}`,
    (value): value is number => readPositiveInteger(value, max) !== undefined,
    set
  );

/**
 * For the keys that decide who gets in, where the hub listens and which database it opens:
 * ignoring one of these leaves the hub less guarded, or on other data, than its owner wrote.
 */
const refusedIfWrong = (rule: ConfigKeyRule): ConfigKeyRule => ({ ...rule, refused: true });

/** Every config.toml key the hub reads. Unknown keys are accepted: other versions share the file. */
const TOML_KEY_RULES: Record<string, Record<string, ConfigKeyRule>> = {
  server: {
    host: refusedIfWrong(
      keyRule(
        'a host name or an address',
        (value): value is string => isText(value) && value.trim() !== '',
        (cfg, v) => (cfg.server.host = v)
      )
    ),
    port: refusedIfWrong(count((cfg, v) => (cfg.server.port = v), 65_535)),
    publicUrl: text((cfg, v) => (cfg.server.publicUrl = v)),
    allowedOrigins: textList((cfg, v) => (cfg.server.allowedOrigins = normalizeOriginList(v))),
  },
  database: { path: refusedIfWrong(text((cfg, v) => (cfg.database.path = v))) },
  uploads: { dir: text((cfg, v) => (cfg.uploads.dir = v)) },
  images: { dir: text((cfg, v) => (cfg.images.dir = v)) },
  tool_images: { dir: text((cfg, v) => (cfg.toolImages.dir = v)) },
  agents: { dir: text((cfg, v) => (cfg.agents.dir = v)) },
  skills: { dir: text((cfg, v) => (cfg.skills.dir = v)) },
  library: {
    backup_dir: text((cfg, v) => (cfg.library.backupDir = v)),
    backup_retention_count: count((cfg, v) => (cfg.library.backupRetentionCount = v)),
    backup_retention_bytes: count((cfg, v) => (cfg.library.backupRetentionBytes = v)),
  },
  checkpoints: {
    dir: text((cfg, v) => (cfg.checkpoints.dir = v)),
    max_file_bytes: count((cfg, v) => (cfg.checkpoints.maxFileBytes = v)),
  },
  auth: {
    secret: refusedIfWrong(text((cfg, v) => (cfg.auth.secret = v))),
    url: refusedIfWrong(text((cfg, v) => (cfg.auth.url = v))),
  },
  security: {
    trustProxy: refusedIfWrong(flag((cfg, v) => (cfg.security.trustProxy = v))),
    allowDirectLoopback: refusedIfWrong(flag((cfg, v) => (cfg.security.allowDirectLoopback = v))),
    allowSignUp: refusedIfWrong(flag((cfg, v) => (cfg.security.allowSignUp = v))),
  },
  updates: {
    check: flag((cfg, v) => (cfg.updates.check = v)),
    // Any other value refuses, with its own message.
    channel: keyRule(
      'a channel',
      (value): value is unknown => value !== undefined,
      (cfg, v) => {
        assertValidUpdatesChannel('config.toml', v);
        cfg.updates.channel = v;
      }
    ),
  },
  environments: {
    lts_refresh: flag((cfg, v) => (cfg.environments.ltsRefresh = v)),
    installs_enabled: flag((cfg, v) => (cfg.environments.installsEnabled = v)),
  },
  terminal: {
    enabled: refusedIfWrong(flag((cfg, v) => (cfg.terminal.enabled = v))),
    idle_timeout_minutes: count((cfg, v) => (cfg.terminal.idleTimeoutMinutes = v)),
    max_sessions_per_user: count((cfg, v) => (cfg.terminal.maxSessionsPerUser = v)),
    scrollback_kib: count(
      (cfg, v) => (cfg.terminal.scrollbackKib = v),
      TERMINAL_SCROLLBACK_KIB_MAX
    ),
  },
  chatgpt: {
    auth_base_url: text((cfg, v) => (cfg.chatgpt.authBaseUrl = v || cfg.chatgpt.authBaseUrl)),
    api_base_url: text((cfg, v) => (cfg.chatgpt.apiBaseUrl = v || cfg.chatgpt.apiBaseUrl)),
  },
  secret_store: {
    unsafe_file_fallback_dir: text((cfg, v) => (cfg.secretStore.unsafeFileFallbackDir = v)),
  },
};

/** The type of a TOML value. Errors name this and never the value, which can be a secret. */
function tomlTypeName(value: unknown): string {
  if (typeof value === 'string') return value.trim() === '' ? 'empty' : 'a string';
  if (typeof value === 'boolean') return 'a boolean';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'an integer' : 'a decimal number';
  }
  if (Array.isArray(value)) return 'a list';
  return isTomlTable(value) ? 'a table' : 'a date or time';
}

/** Applies parsed TOML sections onto a config object. */
function applyToml(cfg: MangoConfig, parsed: Record<string, unknown>, tomlPath: string): void {
  const refused: string[] = [];
  for (const [section, rules] of Object.entries(TOML_KEY_RULES)) {
    if (!Object.hasOwn(parsed, section)) continue;
    const table = parsed[section];
    if (!isTomlTable(table)) {
      const problem = `[${section}] is ${tomlTypeName(table)}, expected a table`;
      if (Object.values(rules).some((rule) => rule.refused)) refused.push(problem);
      else cfg.configWarnings.push(`${tomlPath}: ${problem}; the defaults apply.`);
      continue;
    }
    for (const [key, rule] of Object.entries(rules)) {
      if (!Object.hasOwn(table, key) || rule.apply(cfg, table[key])) continue;
      // A number that is out of range has the right type, so its type alone would not explain it.
      const found =
        typeof table[key] === 'number' && rule.expected.startsWith('a positive integer')
          ? 'out of range or not an integer'
          : tomlTypeName(table[key]);
      const problem = `${section}.${key} is ${found}, expected ${rule.expected}`;
      if (rule.refused) refused.push(problem);
      else cfg.configWarnings.push(`${tomlPath}: ${problem}; the default applies.`);
    }
  }
  if (refused.length > 0) {
    throw new ConfigFileError(
      `Invalid config file ${tomlPath}: ${refused.join('; ')}. Correct the file and try again.`
    );
  }
}

/** Applies .env overrides onto a config object. */
function applyEnvOverrides(cfg: MangoConfig, env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) {
    const applier = ENV_KEY_MAP[key];
    if (applier && value) {
      applier(cfg, value);
    }
  }
}

/** Resolves a configured path, warning when the data is still where an earlier version put it. */
function resolveSetting(cfg: MangoConfig, setting: string, userPath: string): string {
  const { path, replaces } = resolveUserPath(userPath, {
    configDir: dirname(cfg.configFilePath),
    standalone: isStandaloneExecutable(),
  });
  if (replaces !== undefined) {
    cfg.configWarnings.push(
      `${setting} "${userPath}" means ${replaces}, but the data is at ${path}, where an earlier ` +
        `version put it, so ${path} is still used. Move it, or write its absolute path.`
    );
  }
  return path;
}

/** A configured directory, or `~/.mango/<name>` when empty. */
function resolveDataDir(cfg: MangoConfig, setting: string, dir: string, name: string): string {
  return dir ? resolveSetting(cfg, setting, dir) : join(getHomeMangoDir(), name);
}

/** Computes derived values after all overrides are applied. */
function computeDerived(cfg: MangoConfig, tomlPath: string): void {
  cfg.configFilePath = tomlPath;

  // The container marker is a fact about the runtime, not a preference, so it
  // is OR-ed over whatever MANGO_CONTAINER asked for.
  cfg.environments.container = cfg.environments.container || existsSync('/.dockerenv');

  // `[::1]` is how an IPv6 address reads in a URL; a socket takes it bare.
  cfg.server.host = withoutIpv6Brackets(cfg.server.host);

  // auth.url defaults to the server address (matches the running-server log).
  if (!cfg.auth.url) {
    cfg.auth.url = `http://${browserHost(cfg.server.host)}:${cfg.server.port}`;
  }
  assertValidAuthUrl(cfg.auth.url);

  // database.path: auto-detect when empty
  if (!cfg.database.path) {
    cfg.database.path = join(getHomeMangoDir(), 'database.sqlite');
  } else if (cfg.database.path !== ':memory:') {
    cfg.database.path = resolveSetting(cfg, 'database.path', cfg.database.path);
  }

  cfg.uploads.dir = resolveDataDir(cfg, 'uploads.dir', cfg.uploads.dir, 'uploads');
  cfg.images.dir = resolveDataDir(cfg, 'images.dir', cfg.images.dir, 'images');
  cfg.toolImages.dir = resolveDataDir(cfg, 'tool_images.dir', cfg.toolImages.dir, 'tool-images');
  cfg.agents.dir = resolveDataDir(cfg, 'agents.dir', cfg.agents.dir, 'agents');
  cfg.skills.dir = resolveDataDir(cfg, 'skills.dir', cfg.skills.dir, 'skills');
  cfg.library.backupDir = resolveDataDir(
    cfg,
    'library.backup_dir',
    cfg.library.backupDir,
    'library-backups'
  );
  cfg.checkpoints.dir = resolveDataDir(cfg, 'checkpoints.dir', cfg.checkpoints.dir, 'checkpoints');

  if (cfg.secretStore.unsafeFileFallbackDir) {
    cfg.secretStore.unsafeFileFallbackDir = resolveSetting(
      cfg,
      'secret_store.unsafe_file_fallback_dir',
      cfg.secretStore.unsafeFileFallbackDir
    );
  }

  // The API process serves the frontend, so its own origin is the one every
  // default install needs.
  //
  // In standalone mode the runner scripts (run.sh / run.bat) launch the binary with
  // API_PORT set to whatever port the user chose. The binary reads that value via
  // process.env, applies it as cfg.server.port (step 3 of loadConfig), and then
  // computeDerived() runs — so sPort below is already the final resolved port,
  // regardless of whether it came from config.toml, .env, or API_PORT.
  //
  // The browser sends Origin: http://<host>:<sPort> on CORS preflight requests
  // (e.g. POST with JSON body). The Elysia CORS middleware, Better Auth
  // trustedOrigins, and the realtime handshake all validate against corsOrigins,
  // so this origin must be present or same-origin requests from the served
  // frontend are rejected.
  //
  // A split deployment — the bundle built with MANGO_API_URL and served from
  // somewhere else — has no origin here to derive, so the user names it:
  // `server.allowedOrigins` in config.toml, or ALLOWED_ORIGINS in the
  // environment. Those are unioned in rather than replacing the defaults, so
  // configuring one never breaks a local browser session.
  assertValidAllowedOrigins(cfg.server.allowedOrigins);
  const sHost = cfg.server.host;
  const sPort = cfg.server.port;
  const origins = new Set([`http://localhost:${sPort}`, `http://127.0.0.1:${sPort}`]);
  if (sHost !== 'localhost' && sHost !== '127.0.0.1') {
    origins.add(`http://${formatHostForUrl(sHost)}:${sPort}`);
  }
  for (const origin of cfg.server.allowedOrigins) origins.add(origin);
  cfg.corsOrigins = [...origins];
}

/**
 * True when running under the Bun test runner, which sets NODE_ENV=test.
 * The one seam production code may branch on: background work that must
 * never run against a real network or filesystem during `bun test` checks
 * this instead of reading `NODE_ENV` itself.
 * // Usage: if (isTestRuntime()) { ... }
 */
export function isTestRuntime(): boolean {
  // allow-node-env: selects the isolated test config path; moving this seam
  // risks clobbering a real user file.
  return process.env.NODE_ENV === 'test';
}

/**
 * The single managed config location for the Bun test runner. Every test that
 * does not provide its own config file shares this path, and the test
 * environment deletes the file between tests — so config-file connector writes
 * from one test cannot leak into another test's reads. Scoped by pid and Bun
 * worker id to stay isolated across worker processes. Lives under the user's
 * home dir (not the OS temp dir) so CodeQL does not flag the read path as an
 * "insecure temporary file" — the test environment owns its lifecycle and
 * removes the directory in `afterAll`.
 * // Usage: loadConfigForTest({ configFilePath: TEST_MANAGED_CONFIG_PATH })
 */
export const TEST_MANAGED_CONFIG_DIR = join(
  homedir(),
  `.mangostudio-test-${process.pid}-${process.env.BUN_TEST_WORKER_ID ?? '0'}`
);
export const TEST_MANAGED_CONFIG_PATH = join(TEST_MANAGED_CONFIG_DIR, 'config.toml');

/**
 * Points every writable directory a test left empty at the managed test
 * directory. `computeDerived` resolves an empty one to ~/.mango, so a directory
 * missing here makes tests write to the machine they run on. They sit beside
 * the managed config file, as they sit beside ~/.mango/config.toml in
 * production, so a probe's config home and its `mango-*` locations share one
 * root.
 */
function applyTestDirectories(cfg: MangoConfig): void {
  const testDir = (dir: string, name: string) => dir || join(TEST_MANAGED_CONFIG_DIR, name);
  cfg.uploads.dir = testDir(cfg.uploads.dir, 'uploads');
  cfg.images.dir = testDir(cfg.images.dir, 'images');
  cfg.toolImages.dir = testDir(cfg.toolImages.dir, 'tool-images');
  cfg.agents.dir = testDir(cfg.agents.dir, 'agents');
  cfg.skills.dir = testDir(cfg.skills.dir, 'skills');
  cfg.library.backupDir = testDir(cfg.library.backupDir, 'library-backups');
  cfg.checkpoints.dir = testDir(cfg.checkpoints.dir, 'checkpoints');
}

let warnedTestSandboxFallback = false;

/**
 * Builds an isolated, in-memory config for the Bun test runner. Used when a
 * caller reaches for configuration before the test environment installed it
 * (e.g. tests started from the repo root, where the workspace bunfig preload
 * never runs). This guarantees a test process can never read or write the
 * developer's real ~/.mango database, secrets, or uploads.
 */
function loadTestSandboxConfig(): MangoConfig {
  const cfg = cloneDefaults();
  cfg.database.path = ':memory:';
  cfg.auth.secret = 'test-sandbox-secret-at-least-32-characters';
  applyTestDirectories(cfg);
  computeDerived(cfg, TEST_MANAGED_CONFIG_PATH);

  if (!warnedTestSandboxFallback) {
    warnedTestSandboxFallback = true;
    console.warn(
      '[config] Configuration was requested before the test environment was ' +
        'initialized; falling back to an isolated in-memory sandbox so the real ' +
        '~/.mango is never touched. If a database-backed test then fails with a ' +
        'missing table, it was started without the preload — run API tests via ' +
        '`bun run --filter @mangostudio/api test:unit` (see docs/reference/testing.md).'
    );
  }
  return cfg;
}

/**
 * The configuration file is there but cannot be used: unreadable, not TOML, or a guarded key has
 * the wrong type. Going on with defaults would open another database and reopen sign-up.
 */
export class ConfigFileError extends CliError {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigFileError';
  }
}

/** The text of a file the configuration comes from, or null when there is no such file. */
function readConfigText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    throw new ConfigFileError(`Cannot read config file ${path}: ${message}`);
  }
}

function parseConfigToml(tomlPath: string, content: string): Record<string, unknown> {
  try {
    return parseTomlDocument(content);
  } catch {
    throw new ConfigFileError(
      `Cannot parse config file ${tomlPath}, ${describeTomlError(content)}. Correct the file and try again.`
    );
  }
}

const printedWarnings = new Set<string>();

/**
 * Loads configuration from config.toml with .env overrides.
 * @param overridePath - Force a specific config.toml path (for tests).
 * @throws {CliError} When the file or a value in it cannot be used.
 */
export function loadConfig(overridePath?: string): MangoConfig {
  // Safety net: under the test runner an absent overridePath means something
  // reached for config before the test environment was set up. Never fall
  // through to the real ~/.mango here. Callers that pass an explicit
  // overridePath (the config-loader tests) keep the real resolution behavior.
  if (overridePath === undefined && isTestRuntime()) {
    return loadTestSandboxConfig();
  }

  const cfg = cloneDefaults();
  // Images supply a reachable fallback; explicit TOML and API_HOST still win.
  cfg.server.host = process.env.MANGOSTUDIO_DEFAULT_API_HOST || cfg.server.host;
  let frontendPortInToml = false;

  // 1. Determine and read config.toml
  const tomlPath = overridePath ?? resolveConfigTomlPath();
  const content = readConfigText(tomlPath);
  if (content !== null) {
    const parsed = parseConfigToml(tomlPath, content);
    // Either key: host is as deprecated (and as ignored) as port.
    const frontend = isTomlTable(parsed.frontend) ? parsed.frontend : {};
    frontendPortInToml = frontend.port !== undefined || frontend.host !== undefined;
    if (typeof frontend.host === 'string') cfg.frontend.host = frontend.host;
    if (typeof frontend.port === 'number') cfg.frontend.port = frontend.port;
    applyToml(cfg, parsed, tomlPath);
  }

  // 2. Read .env next to config.toml (overrides config.toml)
  const envOverrides = parseRuntimeEnvContent(readConfigText(getConfigEnvFilePath(tomlPath)) ?? '');
  applyEnvOverrides(cfg, envOverrides);

  // 3. Apply process.env (highest priority — works in dev and standalone binary)
  applyEnvOverrides(cfg, process.env as Record<string, string>);

  // 4. Compute derived values
  computeDerived(cfg, tomlPath);

  // 5. Report a setting that still parses but no longer does anything. Asked
  // of the sources rather than of cfg, which cannot distinguish an explicit
  // 5173 from the default one.
  if (frontendPortInToml || envOverrides.FRONTEND_PORT || process.env.FRONTEND_PORT) {
    warnFrontendPortDeprecated(cfg.server.port);
  }

  for (const warning of cfg.configWarnings) {
    if (printedWarnings.has(warning)) continue;
    printedWarnings.add(warning);
    console.warn(`[config] ${warning}`);
  }

  return cfg;
}

/**
 * Whether the hub runs in a container. Answers without a usable config.toml too, because
 * `rollback` and the install probe have to work then.
 *
 * @example
 * const container = isContainerRuntime();
 */
export function isContainerRuntime(load: () => MangoConfig = getConfig): boolean {
  try {
    return load().environments.container;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return parseBooleanFlag(process.env.MANGO_CONTAINER ?? '') || existsSync('/.dockerenv');
  }
}

/**
 * Why the configuration on disk cannot be loaded, or undefined when it can. Asked before anything
 * that ends a running hub: its successor would refuse to start.
 *
 * @example
 * const problem = findConfigProblem();
 */
export function findConfigProblem(load: () => MangoConfig = loadConfig): string | undefined {
  try {
    load();
    return undefined;
  } catch (error) {
    if (error instanceof CliError) return error.message;
    throw error;
  }
}

// -- Singleton management --

let configInstance: MangoConfig | null = null;

/**
 * Returns the cached config singleton. Loads from disk on first call.
 */
export function getConfig(): MangoConfig {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
}

/**
 * Reads the configuration again in a running process. When the file cannot be used, this throws
 * and the values already loaded stay.
 *
 * @example
 * const { environments } = reloadConfig();
 */
export function reloadConfig(): MangoConfig {
  configInstance = loadConfig();
  return configInstance;
}

/**
 * Clears the cached singleton (for tests).
 */
export function resetConfig(): void {
  configInstance = null;
}

/**
 * Sets the config singleton from partial overrides without reading any file.
 * Intended for tests only.
 */
export function loadConfigForTest(partial: Partial<MangoConfig> = {}): MangoConfig {
  const cfg = cloneDefaults();

  // Apply partial overrides
  for (const section of Object.keys(DEFAULT_CONFIG) as (keyof typeof DEFAULT_CONFIG)[]) {
    Object.assign(cfg[section], partial[section]);
  }
  if (partial.corsOrigins) cfg.corsOrigins = partial.corsOrigins;

  // Default to the single managed test config path (not /dev/null, which
  // *exists* and makes config-file connector sync run against an empty file —
  // silently deleting just-created connectors). The test environment removes
  // this file between tests, so config-file writes never leak across tests.
  if (!cfg.database.path) cfg.database.path = ':memory:';
  applyTestDirectories(cfg);
  const configFilePath = partial.configFilePath ?? TEST_MANAGED_CONFIG_PATH;

  computeDerived(cfg, configFilePath);

  configInstance = cfg;
  return cfg;
}
