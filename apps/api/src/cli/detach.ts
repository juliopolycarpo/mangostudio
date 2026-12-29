/**
 * Start the server as a detached background process by re-executing this same
 * binary with the hidden `__serve` subcommand, redirecting its output to a log
 * file, and confirming it actually came up before reporting success.
 */

import { closeSync, mkdirSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { HIDDEN_WINDOW } from '@mangostudio/shared/process';

import { RUNTIME_CONFIG_ENV_KEYS } from '../lib/config';
import { getConfig, RUNTIME_CONFIG_ENV_KEYS } from '../lib/config';
import { HUB_LOG_FILE_ENV, RESTART_WAIT_PID_ENV } from '../lib/hub-launch-env';
import { listenTarget } from '../lib/ip-address';
import { ensureRuntimeDirs, getServerLogPath } from '../lib/mango-paths';
import { isStandaloneExecutable } from '../lib/runtime-paths';
import { PRIVATE_DIR_MODE, SECRET_FILE_MODE } from '../lib/safe-file';
import { readState, type ServerState } from '../lib/server-state';
import { storageRefusal } from '../lib/unwritable-storage';
import type { HubExecutable } from '../modules/machine/domain/hub-executable';
import { isUpdatingDatabase, refusalInLog } from '../server/start-log-markers';
import { CliError } from './errors';
import { confirmsHealthy } from './health';
import { createProcessController, type ProcessController } from './process-control';
import { RESTART_WAIT_TIMEOUT_MS } from './restart-handshake';
import { sleep } from './sleep';

export interface DetachResult {
  pid: number;
  port: number;
  logFile: string;
}

export interface DetachOptions {
  /**
   * A pid the child waits on before it binds. Set by `restart`, whose child
   * is spawned while the old server is still shutting down.
   */
  waitForPid?: number;
  /**
   * Run this argv instead of re-execing the current binary. A restart after
   * an installer upgrade passes the `current` pointer here, so the successor
   * launches the new version rather than the build that is restarting it.
   */
  executable?: readonly string[];
}

/**
 * Spawn options that route a restart through the launcher a package manager
 * owns, when there is one, or the installer's `current` pointer when this
 * process resolves to it. Every other pointer kind keeps today's behaviour
 * (re-exec this binary), so an upgrade never changes what a non-installer
 * restart does.
 * // Usage: spawnDetached(port, host, {}, { waitForPid, ...restartExecutableOptions(currentHubExecutable(), origin.launcherPath) })
 */
export function restartExecutableOptions(
  executable: Pick<HubExecutable, 'pointer' | 'argv'>,
  launcherPath?: string
): Pick<DetachOptions, 'executable'> {
  // A manager-owned install is launched through a path that follows the
  // manager's upgrade (`~/.cargo/bin/mangostudio`, Homebrew's
  // `<prefix>/bin/mangostudio`, ...). `process.execPath` names the version
  // directory this process came from, so after a delegated upgrade re-execing
  // it starts the *old* build again — and Homebrew may have removed that
  // directory outright when it cleaned the Cellar. Callers pass the path
  // through `restartLauncher`. A launcher that supervises the binary as a
  // child is fine here: `confirmStarted` below accepts the hub it started
  // rather than requiring the spawned pid.
  if (launcherPath) return { executable: [launcherPath] };
  return executable.pointer === 'current' ? { executable: executable.argv } : {};
}

export interface DetachDeps {
  controller: ProcessController;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Spawn the detached child writing to logFile and return its pid. */
  spawn: (port: number, host: string, logFile: string, options: DetachOptions) => number;
  readState: typeof readState;
  confirmsHealthy: typeof confirmsHealthy;
  /** The child's log so far, or an empty string when it wrote none. */
  readLog: (logFile: string) => Promise<string>;
}

const START_TIMEOUT_MS = 5000;
/** The longest a start may spend copying and migrating a large database. */
const DATABASE_UPDATE_TIMEOUT_MS = 30 * 60_000;
const POLL_INTERVAL_MS = 100;

/**
 * Spawn a detached server and resolve once it is healthy. `pid` is the hub's,
 * which differs from the spawned process when the executable is a launcher
 * that supervises the binary. // Usage: await spawnDetached(3001, 'localhost')
 */
export async function spawnDetached(
  port: number,
  host: string,
  deps: Partial<DetachDeps> = {},
  options: DetachOptions = {}
): Promise<DetachResult> {
  const d = resolveDeps(deps);
  const logFile = getServerLogPath(d.now());
  const spawnedAt = d.now();
  let childPid: number;
  try {
    await ensureRuntimeDirs();
    childPid = d.spawn(port, host, logFile, options);
  } catch (error) {
    throw storageRefusal(error, getConfig().database.path);
  }

  const budget = START_TIMEOUT_MS + (options.waitForPid ? RESTART_WAIT_TIMEOUT_MS : 0);
  const hubPid = await confirmStarted(
    { pid: childPid, port, host, logFile, spawnedAt, predecessorPid: options.waitForPid },
    d,
    budget
  );
  return { pid: hubPid, port, logFile };
}

interface PendingChild {
  pid: number;
  port: number;
  host: string;
  logFile: string;
  /** `now()` just before the spawn: a state file older than this was not written by the child. */
  spawnedAt: number;
  /** The hub this child replaces, whose state file may still be on disk. */
  predecessorPid: number | undefined;
}

/**
 * Whether a state file was written by the hub this spawn produced. The spawned
 * pid is the hub when the executable becomes the binary; a launcher that runs
 * the binary as a child (the pnpm shim, the Windows cargo shim) writes its
 * child's pid instead, so a hub that is not the spawned process also counts
 * when it started after the spawn and is not the predecessor. Both guards keep
 * the old hub's leftover file from reading as the successor.
 */
function namesSpawnedHub(state: ServerState, child: PendingChild, d: DetachDeps): boolean {
  if (state.pid === child.pid) return true;
  return (
    state.pid !== child.predecessorPid &&
    state.startedAt >= child.spawnedAt &&
    d.controller.isAlive(state.pid)
  );
}

/**
 * Poll until the hub the spawn produced is healthy, or fail fast if the
 * spawned process dies or the budget runs out; resolves to the hub's pid. A
 * bind to one explicit LAN address cannot be probed over loopback, so there
 * the state file is the readiness signal — see `confirmsHealthy`.
 *
 * The child's log says why it refused to start, and whether it is still
 * updating its database. The budget starts again when that update ends, since
 * copying and migrating a large one takes longer than a whole start.
 */
async function confirmStarted(
  child: PendingChild,
  d: DetachDeps,
  timeoutMs: number
): Promise<number> {
  const updateDeadline = d.now() + DATABASE_UPDATE_TIMEOUT_MS;
  let deadline = d.now() + timeoutMs;

  while (d.now() < deadline) {
    if (!d.controller.isAlive(child.pid)) {
      const refusal = refusalInLog(await d.readLog(child.logFile));
      throw new CliError(
        refusal === undefined
          ? `Server failed to start. See logs: ${child.logFile}`
          : `Server failed to start: ${refusal}\nLogs: ${child.logFile}`
      );
    }
    if (d.now() < updateDeadline && isUpdatingDatabase(await d.readLog(child.logFile))) {
      deadline = Math.min(d.now() + timeoutMs, updateDeadline);
    }
    const state = await d.readState();
    if (
      state &&
      namesSpawnedHub(state, child, d) &&
      (await d.confirmsHealthy(child.host, child.port))
    ) {
      return state.pid;
    }
    await d.sleep(POLL_INTERVAL_MS);
  }

  throw new CliError(
    `Server did not become healthy within ${timeoutMs / 1000}s. See logs: ${child.logFile}`
  );
}

/**
 * Flags every PowerShell host this project starts is given, whether it runs a
 * script file (`installer-invocation.ts`'s `installerArgv`) or a command
 * string (`spawnDetachedWaiter` below). `-ExecutionPolicy Bypass` is not only
 * about the script we wrote: with the machine on the default `Restricted`
 * policy, `npm`/`pnpm` resolve to their `.ps1` shim ahead of the `.cmd` one,
 * and the host refuses to run it — so a delegated upgrade would fail for
 * anyone who installed through CMD without ever enabling scripts.
 * // Usage: ['powershell.exe', ...POWERSHELL_HOST_FLAGS, '-Command', script]
 */
export const POWERSHELL_HOST_FLAGS: readonly string[] = [
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
];

/**
 * Windows system variables a spawned child needs to resolve executables
 * (COMSPEC/PATHEXT), locate its data directories, and detect host
 * architecture (PROCESSOR_ARCHITECTURE/PROCESSOR_ARCHITEW6432 — set by a
 * 32-bit process running under WOW64). Shared by `DETACH_ENV_ALLOWLIST`
 * below and `installer-invocation.ts`'s `SCRIPT_ENV_PASSTHROUGH` (the env the
 * embedded install script runs with), so a key added for one reaches the
 * other instead of drifting between two copied lists.
 */
export const WINDOWS_SYSTEM_ENV_KEYS: readonly string[] = [
  'SystemRoot',
  'windir',
  'SystemDrive',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  // Without it Windows PowerShell can hang while it loads a module.
  'PSModulePath',
  // Vendor install scripts ask it whether this is Windows.
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
];

/**
 * Where the user's tools keep their configuration, sign-ins and certificates. The Local runtime
 * finds agents, version managers and Git's credentials with them, so a hub that loses them works
 * from a terminal and not in the background. All are paths or names of a location, none a secret
 * or a command. `DBUS_SESSION_BUS_ADDRESS` is left out: such an address can name a program to run.
 */
const USER_TOOL_ENV_KEYS: readonly string[] = [
  'SHELL',
  'ZDOTDIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CURSOR_CONFIG_DIR',
  'NVM_DIR',
  'NVM_HOME',
  'NVM_SYMLINK',
  'FNM_DIR',
  'VOLTA_HOME',
  'BUN_INSTALL',
  'GH_CONFIG_DIR',
  'GH_HOST',
  'GNUPGHOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'GIT_PROXY_SSL_CAINFO',
];

/**
 * What a hub in the background needs from the environment it was started from, whether `serve -d`
 * or a service unit starts it. Beside {@link RUNTIME_CONFIG_ENV_KEYS}, which `config.ts` owns.
 */
export const BACKGROUND_HUB_ENV_KEYS: readonly string[] = [
  // Runtime vars read directly from process.env (not part of ENV_KEY_MAP). A hub that dropped
  // VERSION would report `dev` next to a checkout that reports otherwise.
  'VERSION',
  'MANGOSTUDIO_DIAGNOSTIC_LOGS',
  // getRuntimeBinaryOverride (config.ts) reads this on every stdio launch: the background hub has
  // to honor what the operator exported, not only the process that happened to read it first.
  'MANGOSTUDIO_RUNTIME_BINARY',
  // Where the Local runtime reads its slot, the user's consent to limits included.
  'MANGO_HOME',
  // Executable lookup (the shell-exec tool) and outbound TLS/proxy reachability to provider APIs.
  'PATH',
  'TZ',
  'LANG',
  'LC_ALL',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  ...USER_TOOL_ENV_KEYS,
];

/** Sockets of the current login. A detached hub can use them; a service unit outlives them. */
const LOGIN_SESSION_ENV_KEYS: readonly string[] = ['SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR'];

/**
 * Runtime env keys forwarded to detached child processes.
 * Connector secrets and other injectable credentials are excluded; only the
 * runtime configuration (config.ts `RUNTIME_CONFIG_ENV_KEYS`) plus the system and
 * networking variables the server actually needs to run are forwarded.
 */
export const DETACH_ENV_ALLOWLIST = new Set<string>([
  // Runtime configuration, including image defaults, comes from config.ts so
  // new keys reach detached children without editing two lists.
  ...RUNTIME_CONFIG_ENV_KEYS,
  ...BACKGROUND_HUB_ENV_KEYS,
  HUB_LOG_FILE_ENV,
  // Who launched this hub, so a `serve -d` child still knows how it was
  // installed — detectInstallOrigin reads these, and an upgrade started from
  // the detached child needs the same answer the foreground process had.
  'MANGOSTUDIO_LAUNCHER',
  'MANGOSTUDIO_LAUNCHER_PATH',
  // The update check's own opt-outs (update-check.ts's
  // `updateCheckSkipReason`). Dropping them turns `NO_UPDATE_NOTIFIER=1
  // mangostudio serve -d` into a hub that reaches the release host anyway —
  // the privacy choice has to survive the spawn, not just the CLI process
  // that made it.
  'NO_UPDATE_NOTIFIER',
  'DO_NOT_TRACK',
  'CI',
  // Bun.spawn replaces (not merges) the child's environment, so omitting
  // these would leave the detached server without a home or a temporary
  // directory. A service manager sets them itself.
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TMPDIR',
  'TMP',
  'TEMP',
  // allow-node-env: passes the variable through to detached children; it is
  // not a production branch.
  'NODE_ENV',
  // Windows runtime essentials. Bun.spawn replaces the env, and without these a
  // detached Windows server loses networking/crypto (SystemRoot/windir),
  // executable resolution for the shell tools (COMSPEC/PATHEXT), the standard
  // data directories provider SDKs read, and — without ProgramFiles /
  // ProgramW6432 — wsl-executable.ts's MSI lookup, which falls back to the
  // System32 launcher stub and reintroduces the console-window flash this hub
  // spawns wsl.exe directly to avoid (see wsl-executable.ts).
  ...WINDOWS_SYSTEM_ENV_KEYS,
  ...LOGIN_SESSION_ENV_KEYS,
]);

/**
 * The subset of `source` whose keys are in `allowlist` or start with one of
 * `prefixes`, dropping anything unset. Exported for callers outside this
 * module that need a narrower env than the hub's full one but cannot name
 * every key up front — a package-manager delegate, for instance, needs
 * `npm_config_*`/`HOMEBREW_*` without enumerating every value npm or
 * Homebrew might set.
 * // Usage: pickAllowedEnv(process.env, ['PATH'], ['npm_config_'])
 */
export function pickAllowedEnv(
  source: NodeJS.ProcessEnv,
  allowlist: ReadonlySet<string> | readonly string[],
  prefixes: readonly string[] = []
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  if (prefixes.length > 0) {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      if (prefixes.some((prefix) => key.startsWith(prefix))) env[key] = value;
    }
  }
  return env;
}

/**
 * Build a minimal env for a detached `__serve` child, forwarding only
 * runtime configuration variables from the parent's environment.
 * // Usage: buildDetachedEnv('localhost', 3001, '/tmp/server.log')
 */
export function buildDetachedEnv(
  host: string,
  port: number,
  logFile: string,
  options: DetachOptions = {}
): Record<string, string> {
  const env = pickAllowedEnv(process.env, DETACH_ENV_ALLOWLIST);

  // Always apply the explicit spawn parameters as overrides.
  env.API_HOST = host;
  env.API_PORT = String(port);
  env[HUB_LOG_FILE_ENV] = logFile;
  if (options.waitForPid !== undefined) {
    env[RESTART_WAIT_PID_ENV] = String(options.waitForPid);
  }

  return env;
}

/**
 * Re-exec this binary (or `bun <entry>` in dev) with the hidden __serve
 * command and return its pid, without waiting for it to come up. `restart`
 * from inside the server uses this directly: the child waits for this
 * process to exit, so this process cannot also wait for the child.
 * // Usage: spawnServeChild(3001, 'localhost', logFile, { waitForPid: process.pid })
 */
export function spawnServeChild(
  port: number,
  host: string,
  logFile: string,
  options: DetachOptions
): number {
  const logFd = openSync(logFile, 'a', SECRET_FILE_MODE);
  try {
    const proc = Bun.spawn({
      cmd: buildServeCommand(host, port, options.executable),
      env: buildDetachedEnv(host, port, logFile, options),
      detached: true,
      stdin: 'ignore',
      stdout: logFd,
      stderr: logFd,
      ...HIDDEN_WINDOW,
    });
    proc.unref();
    return proc.pid;
  } finally {
    // The child holds its own copy of the descriptor; release ours.
    closeSync(logFd);
  }
}

export interface SpawnDetachedWaiterInput {
  /** The package manager command to run once the wait is over, e.g. `['npm', 'install', '-g', 'mangostudio@latest']`. */
  readonly argv: readonly string[];
  /**
   * The pid(s) to wait on before running the manager. A single pid for the
   * common case; a list when the process invoking the upgrade (the CLI) is
   * not the same process holding `mangostudio.exe` open (a live hub) — the
   * manager cannot replace the file until both have exited.
   */
  readonly waitForPid: number | readonly number[];
  /** Where the manager's combined output is appended. */
  readonly logFile: string;
  /**
   * What to run once the manager step has run — the command that brings a
   * hub the caller stopped for this upgrade back up, through the launcher on
   * PATH (never this process's realpath: scoop's is versioned and changes
   * with the upgrade). Runs unconditionally, not gated on the manager's exit:
   * a hub already stopped for the upgrade needs recovering either way, and a
   * fresh `powershell.exe`'s `$LASTEXITCODE` cannot be trusted to reflect it.
   * Its output goes to the same log.
   */
  readonly afterSuccess?: readonly string[];
  /**
   * The env the PowerShell host runs with. The caller curates it — the upgrade
   * engine hands over the same delegate env the POSIX path uses, never this
   * process's full environment, plus whatever `hiddenFromManager` names.
   */
  readonly env: Record<string, string>;
  /**
   * Keys of `env` the manager step must not see, cleared before it runs and
   * restored before `afterSuccess`. The hub's own runtime configuration
   * (`BETTER_AUTH_SECRET`, `DATABASE_PATH`, …) has to reach the comeback
   * command or the hub restarts unconfigured — but a package manager and its
   * postinstall hooks have no business reading it. Values travel in this
   * process's environment, never on a command line.
   */
  readonly hiddenFromManager?: readonly string[];
}

/** Single-quotes a PowerShell string literal, doubling any embedded quote. */
function powerShellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** `& 'program' 'arg'… *>> 'log'`: run argv, appending every stream to the log. */
function loggedInvocation(argv: readonly string[], logFile: string): string {
  const [program, ...args] = argv;
  const invocation = ['&', powerShellQuote(program ?? ''), ...args.map(powerShellQuote)].join(' ');
  return `${invocation} *>> ${powerShellQuote(logFile)}`;
}

/**
 * `hiddenFromManager` as two script fragments: stash the named variables into
 * a hashtable and clear them, then put back whichever were set. Only the key
 * names are written into the script text — the values stay in the host's own
 * environment, out of the process listing.
 */
function hideForManagerSteps(keys: readonly string[]): { before: string; after: string } {
  const list = keys.map(powerShellQuote).join(', ');
  return {
    before: `$mgHidden = @{}; foreach ($k in @(${list})) { $mgHidden[$k] = [Environment]::GetEnvironmentVariable($k); Remove-Item -LiteralPath ('Env:' + $k) -ErrorAction SilentlyContinue }`,
    after: `foreach ($k in @(${list})) { if ($null -ne $mgHidden[$k]) { Set-Item -LiteralPath ('Env:' + $k) -Value $mgHidden[$k] } }`,
  };
}

/**
 * The `-Command` script text a detached waiter runs: wait out one or more
 * pids, invoke the package manager appending its output to the log, and —
 * when an `afterSuccess` step is given — run it unconditionally afterward.
 *
 * The wait has no timeout on purpose: the caller has already confirmed every
 * pid it names is exiting (its own, and a hub it stopped), so giving up early
 * could only start the manager against a file still held open.
 *
 * `afterSuccess` is only ever set once a live hub has already been stopped
 * for this upgrade (see `runWindowsDelegate`), so it is not actually gated on
 * the manager's exit code: a failed or crashed manager still leaves the old
 * binary on disk, and bringing that hub back is the recovery, not a reward
 * for success. Gating it would also be unreliable in practice — a fresh
 * `powershell.exe` starts with `$LASTEXITCODE` as `$null`, `Wait-Process`
 * never touches it, and `npm`/`scoop` on Windows are `.cmd` shims — so
 * `$LASTEXITCODE` cannot be trusted to reflect the manager's own exit.
 * // Usage: buildWaiterCommand({ argv: ['npm', 'install', '-g', 'x'], waitForPid: [123, 456], logFile: 'C:\\log.txt', afterSuccess: ['mangostudio', 'restart'] })
 */
export function buildWaiterCommand(
  input: Pick<
    SpawnDetachedWaiterInput,
    'argv' | 'waitForPid' | 'logFile' | 'afterSuccess' | 'hiddenFromManager'
  >
): string {
  const ids = Array.isArray(input.waitForPid) ? input.waitForPid.join(', ') : input.waitForPid;
  const hidden =
    input.hiddenFromManager && input.hiddenFromManager.length > 0
      ? hideForManagerSteps(input.hiddenFromManager)
      : undefined;
  const steps = [
    `Wait-Process -Id ${ids} -ErrorAction SilentlyContinue`,
    ...(hidden ? [hidden.before] : []),
    loggedInvocation(input.argv, input.logFile),
    ...(hidden ? [hidden.after] : []),
  ];
  if (input.afterSuccess) {
    steps.push(loggedInvocation(input.afterSuccess, input.logFile));
  }
  return steps.join('; ');
}

/**
 * PowerShell's `*>>` redirect does not create a missing parent directory, and
 * nothing guarantees the run dir exists before an upgrade that never started
 * a hub in this session (`ensureRuntimeDirs` is otherwise `serve`'s job).
 * // Usage: ensureLogDir('/home/j/.mango/run/upgrade-1.log')
 */
export function ensureLogDir(logFile: string): void {
  mkdirSync(dirname(logFile), { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * The full `powershell.exe` argv the waiter is spawned as. Split out from
 * `spawnDetachedWaiter` so the host flags — `-ExecutionPolicy Bypass` above
 * all, which is what lets a Restricted machine run `npm.ps1` — are assertable
 * off Windows, where the spawn itself cannot run.
 * // Usage: waiterArgv({ argv: ['npm', 'install', '-g', 'mangostudio@latest'], waitForPid: 1, logFile })
 */
export function waiterArgv(
  input: Pick<
    SpawnDetachedWaiterInput,
    'argv' | 'waitForPid' | 'logFile' | 'afterSuccess' | 'hiddenFromManager'
  >
): string[] {
  return ['powershell.exe', ...POWERSHELL_HOST_FLAGS, '-Command', buildWaiterCommand(input)];
}

/**
 * Windows-only: spawn a detached PowerShell that waits for this process (and
 * a hub the caller stopped) to exit, then runs a package-manager upgrade,
 * logs its output, and optionally brings the hub back — used when the
 * manager that owns the binary would otherwise try to replace a file a
 * running process still holds open.
 * // Usage: spawnDetachedWaiter({ argv: ['npm', 'install', '-g', 'mangostudio@latest'], waitForPid: process.pid, logFile, env })
 */
export function spawnDetachedWaiter(input: SpawnDetachedWaiterInput): number {
  ensureLogDir(input.logFile);
  const proc = Bun.spawn({
    cmd: waiterArgv(input),
    env: input.env,
    detached: true,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    ...HIDDEN_WINDOW,
  });
  proc.unref();
  return proc.pid;
}

/**
 * In a compiled binary, re-exec it directly; in dev, run the entry via bun.
 * An explicit `executable` (the installer's `current` pointer) wins over
 * either default.
 */
function buildServeCommand(host: string, port: number, executable?: readonly string[]): string[] {
  const target = listenTarget(host, port);
  if (executable && executable.length > 0) {
    return [...executable, '__serve', target];
  }
  if (isStandaloneExecutable()) {
    return [process.execPath, '__serve', target];
  }
  return [process.execPath, Bun.main, '__serve', target];
}

function resolveDeps(deps: Partial<DetachDeps>): DetachDeps {
  return {
    controller: deps.controller ?? createProcessController(),
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? sleep,
    spawn: deps.spawn ?? spawnServeChild,
    readState: deps.readState ?? readState,
    confirmsHealthy: deps.confirmsHealthy ?? confirmsHealthy,
    // A log that cannot be read says nothing about the child; its pid still does.
    readLog: deps.readLog ?? ((logFile) => readFile(logFile, 'utf8').catch(() => '')),
  };
}
