/**
 * Boots the MangoStudio API server: migrations, observability restore, frontend
 * wiring, port binding, single-instance state file, and graceful shutdown.
 * Shared by the foreground `serve` and the detached `__serve` startup paths.
 */

import { dirname } from 'node:path';

import { app } from '../app';
import { acquireCaptureLock } from '../backup/capture-lock';
import { CliError } from '../cli/errors';
import { closeDb, getDb } from '../db/database';
import { eraseDeletedText } from '../db/erase-deleted-text';
import { getBuildInfo } from '../lib/build-info';
import {
  assertValidAuthSecret,
  getConfig,
  getVersion,
  isTestRuntime,
  reloadSecretEnv,
} from '../lib/config';
import { isDiskFull } from '../lib/disk-full';
import { hubListenOptions } from '../lib/hub-connection-limits';
import { issueHubControlToken } from '../lib/hub-control';
import { HUB_LOG_FILE_ENV, HUB_SERVICE_UNIT_ENV } from '../lib/hub-launch-env';
import { browserHost, listenTarget } from '../lib/ip-address';
import { ensureRuntimeDirs, getLogsDir, getPidFilePath } from '../lib/mango-paths';
import { closePrivateDataToOtherAccounts } from '../lib/private-files';
import { readProcessStartToken } from '../lib/process-start-token';
import { getSourceFrontendDir } from '../lib/runtime-paths';
import {
  attachStartToken,
  readState,
  removeState,
  type ServerState,
  writeState,
} from '../lib/server-state';
import { unclaimedHubWarning } from '../lib/unclaimed-hub';
import { storageRefusal } from '../lib/unwritable-storage';
import { warmUpLibraryLocationDefaults } from '../modules/app-settings/application/app-settings-service';
import { markPrivateConfigFileKeys } from '../modules/connectors/infrastructure/secret-persistence';
import { onEnvironmentWithdrawn } from '../modules/environments/application/environment-service';
import { externalSessionManager } from '../modules/external-agents/application/external-session-manager';
import {
  reconcileExternalTurns,
  sealOrphanedExternalTurnAttempts,
} from '../modules/external-agents/application/external-turn-recovery';
import { isActiveTurn } from '../modules/generation/application/active-turn-registry';
import { stopRunningReplies } from '../modules/generation/application/reply-shutdown';
import { reconcileStaleTurns } from '../modules/generation/application/turn-recovery';
import { drainProductOperationWork } from '../modules/operations/application/product-operation-work';
import { finishPendingRemovals } from '../modules/removals/application/pending-removals';
import { terminalSessionService } from '../modules/terminals/application/terminal-session-service';
import { runPruneRetry } from '../modules/updates/application/prune-retry';
import { updateChecker } from '../modules/updates/application/update-check';
import { closeAllMcpClients } from '../services/mcp/connection-manager';
import {
  flushObservabilitySnapshot,
  loadObservabilitySnapshot,
} from '../services/providers/core/provider-observability';
import {
  getRuntimeConnectionManager,
  shutdownRuntimeConnections,
} from '../services/runtime-client/runtime-connection-manager';
import { closeRuntimes, closeSessions } from './close-sessions';
import { getDevFrontendDir } from './dev-frontend-dir';
import { EMBEDDED_FRONTEND_DIR, getEmbeddedFrontend } from './embedded-frontend';
import { registerFrontend } from './frontend-static';
import { startHousekeepingSweep } from './housekeeping-sweep';
import { pruneServerLogs } from './hub-log-rotation';
import { runMigrations } from './migrations';
import type { PeriodicSweep } from './periodic-sweep';
import { subscribeRuntimeScopeReaps } from './runtime-scope-reaps';
import { registerShutdownHandler, requestShutdown, SHUTDOWN_BUDGET_MS } from './shutdown-request';
import { startStaleTurnReconcileSweep } from './stale-turn-reconcile-sweep';

export interface ServerHandle {
  port: number;
  host: string;
  stop(): Promise<void>;
}

export interface StartOptions {
  /** Write the single-instance state file once listening (default true). */
  writeStateFile?: boolean;
}

let releaseCaptureLock: (() => Promise<void>) | undefined;

let staleTurnReconcileSweep: PeriodicSweep | null = null;
let housekeepingSweep: PeriodicSweep | null = null;
let stopTerminalIdleReaper: (() => void) | null = null;
let stopUpdateChecks: (() => void) | null = null;
let stopRuntimeScopeReaps: (() => void) | null = null;

/** Start the API server and return a handle. // Usage: await startServer({ writeStateFile: true }) */
export async function startServer(options: StartOptions = {}): Promise<ServerHandle> {
  // Before anything opens the database: see the note on locks there.
  closePrivateDataToOtherAccounts(getConfig());
  const path = getConfig().database.path;
  try {
    if (path !== ':memory:') {
      releaseCaptureLock = await acquireCaptureLock(path);
    }
    return await startServerWithLock(options);
  } catch (error) {
    // Once listening began, in-flight writes may still be settling. Keep the
    // OS-owned lock until exit on a failed startup rather than permit capture.
    if (!app.server) {
      await releaseCaptureLock?.();
      releaseCaptureLock = undefined;
    }
    throw storageRefusal(error, path);
  }
}

async function startServerWithLock(options: StartOptions): Promise<ServerHandle> {
  // Load connector secrets from ~/.mango/.env into process.env. The detach spawn
  // allowlist withholds them from the child's initial env, so the server must
  // self-load them here for environment-source connectors to resolve.
  reloadSecretEnv();

  const cfg = getConfig();
  assertValidAuthSecret(cfg.auth.secret);
  const { port, host } = cfg.server;

  await runMigrations();
  await markPrivateConfigFileKeys();
  // External turns first: they carry their own terminal vocabulary, and the
  // generic sweep below would clear the same rows without recording why.
  await reconcileExternalTurns({ reason: 'hub-restarted' }, getDb());
  await sealOrphanedExternalTurnAttempts(getDb());
  await reconcileStaleTurns({ reasonCode: 'server_restart' }, getDb());
  await loadObservabilitySnapshot();
  stopRuntimeScopeReaps?.();
  stopRuntimeScopeReaps = subscribeRuntimeScopeReaps({
    manager: getRuntimeConnectionManager(),
    onEnvironmentWithdrawn,
    sessions: externalSessionManager,
    terminals: terminalSessionService,
  });
  // Populated only by src/dev.ts, before startServer() runs — never by the
  // binary entry. It is an override for getSourceFrontendDir() alone: the dev
  // build lands in apps/frontend/dist, which that helper resolves against the
  // cwd, and scripts/dev.ts runs the dev script from apps/api.
  const devFrontendDir = getDevFrontendDir();
  const frontendDir =
    devFrontendDir ?? (getEmbeddedFrontend() ? EMBEDDED_FRONTEND_DIR : getSourceFrontendDir());
  registerFrontend(app, frontendDir);

  listenOrExit(port, host);
  staleTurnReconcileSweep = startStaleTurnReconcileSweep(() =>
    reconcileStaleTurns({ reasonCode: 'unknown', isActive: isActiveTurn }, getDb())
  );
  housekeepingSweep = startHousekeepingSweep(getDb(), process.env[HUB_LOG_FILE_ENV] ?? '');
  void housekeepingSweep.run();
  void pruneServerLogs(getLogsDir(), process.env[HUB_LOG_FILE_ENV] ?? '');
  // What a chat or account deletion could not remove before the hub stopped.
  void finishPendingRemovals(getDb()).then(() => eraseDeletedText(getDb()));
  stopTerminalIdleReaper = terminalSessionService.startIdleReaper();
  // Never under `bun test`: a check hits a real host, and nothing in the test
  // suite should depend on GitHub being reachable or on a 24h timer outliving
  // the test that started it.
  if (!isTestRuntime()) {
    stopUpdateChecks = updateChecker.schedule();
    // Fire-and-forget: a leftover version directory from a prune Windows
    // could not finish (the running exe held it open) is worth cleaning up,
    // never worth delaying startup for. No-ops instantly on every other
    // platform and whenever there is nothing pending.
    void runPruneRetry();
    // Fire-and-forget: the settings request that gates the first screen needs
    // the detected agent CLIs, and probing them spawns the Local runtime. Doing
    // it now means that request usually finds the answer ready. Never under
    // `bun test` either: it would spawn a runtime no test asked for.
    void warmUpLibraryLocationDefaults();
  }

  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= gracefulStop());
  registerShutdown(stop);

  if (options.writeStateFile !== false) {
    try {
      await persistState(port, host, frontendDir);
    } catch (error) {
      // `stop` and `status` could not find a hub without the file, so it must not serve.
      await stop().catch((stopError: unknown) => {
        console.warn('[api] Could not stop cleanly:', stopError);
      });
      throw stateFileRefusal(error, getPidFilePath());
    }
  }

  logRunning(host, port, devFrontendDir !== null);
  const warning = await unclaimedHubWarning(host, getDb());
  if (warning) console.warn(`[api] WARNING: ${warning}`);

  return { port, host, stop };
}

/**
 * Bind the server port, exiting with a clear message when it is already in use.
 * Exported so a test can pin the options the real listener receives.
 */
export function listenOrExit(port: number, host: string): void {
  try {
    app.listen(hubListenOptions(host, port));
  } catch (error) {
    if (isAddressInUse(error)) {
      console.error(`[api] Address ${listenTarget(host, port)} is already in use.`);
      process.exit(1);
    }
    throw error;
  }
}

function isAddressInUse(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'EADDRINUSE';
}

/** Why the hub ends when it cannot record itself. Exported for its test. */
export function stateFileRefusal(error: unknown, path: string): CliError {
  const folder = dirname(path);
  if (isDiskFull(error)) {
    return new CliError(
      `The disk is full, so MangoStudio could not write ${path}. Free some space on the disk that holds ${folder}, then start it again.`
    );
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new CliError(
    `MangoStudio could not write ${path}: ${reason}. Make ${folder} writable, then start it again.`
  );
}

/** Record the running instance so status/stop/killserver can manage it. */
async function persistState(port: number, host: string, frontendDir: string): Promise<void> {
  await ensureRuntimeDirs();
  const state: ServerState = {
    pid: process.pid,
    port,
    host,
    startedAt: Date.now(),
    // Set by the detached parent so `status` can surface the log path; empty in foreground.
    logFile: process.env[HUB_LOG_FILE_ENV] ?? '',
    version: getVersion(),
    buildInfo: getBuildInfo(),
    frontendDir,
    // What the CLI presents to `POST /api/control/shutdown`: the stop it can ask for where it
    // has no signal to send (Windows). Issued only here, so a hub without a state file has none.
    controlToken: issueHubControlToken(),
    // Set by the unit a service manager installed, so `restart` knows to go
    // through the supervisor instead of respawning by hand.
    ...(process.env[HUB_SERVICE_UNIT_ENV] ? { service: process.env[HUB_SERVICE_UNIT_ENV] } : {}),
  };
  if (process.platform === 'win32') {
    // Write the file first so the hub is findable at once, then add the token, which on Windows
    // is a native call that can still fail to load. Until then the CLI treats the file as
    // token-less; the binary smoke asserts the compiled hub does get one.
    await writeState(state);
    void attachStartToken({
      readState,
      writeState,
      readToken: () => readProcessStartToken(process.pid),
    }).catch((error: unknown) => {
      console.warn('[api] Could not record the process start token:', error);
    });
    return;
  }
  const startToken = await readProcessStartToken(process.pid);
  await writeState(startToken === undefined ? state : { ...state, startToken });
}

function logRunning(host: string, port: number, devFrontend: boolean): void {
  const shown = browserHost(host);
  console.warn(`[api] MangoStudio API running on http://${shown}:${port}`);
  console.warn(`[api] Scalar UI available at http://${shown}:${port}/scalar`);
  if (devFrontend) {
    console.warn('[api] Rebuild the frontend after edits, then refresh the browser.');
  }
}

/** What a stop keeps of its budget for the state file and the database, after everything else. */
const FINAL_CLEANUP_MS = 1_000;

/**
 * End the running replies, flush observability, close MCP sessions and runtime
 * children, drop the state file, and close the database.
 */
async function gracefulStop(): Promise<void> {
  const startedAt = performance.now();
  // A failed step must not skip the ones after it: each runs, its error is kept, and the first
  // error (all of them, when several) rejects the stop once every step has had its turn.
  const failures: unknown[] = [];
  const attempt = async (step: () => unknown): Promise<void> => {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  };

  // Stop admission immediately, but drain concurrently: active streams and
  // WebSocket close handlers may depend on the session/runtime cleanup below.
  // Observe a rejection now and report it after cleanup, without releasing
  // data ownership before HTTP writers have settled.
  const httpStopped = drainHttp();
  // While MCP servers, vendor sessions and runtimes are all still up: a reply in
  // its grace needs its tools, and one that is cut off must be stored first.
  await attempt(stopRunningReplies);
  const sweep = staleTurnReconcileSweep;
  staleTurnReconcileSweep = null;
  await attempt(() => sweep?.stop());
  const housekeeping = housekeepingSweep;
  housekeepingSweep = null;
  await attempt(() => housekeeping?.stop());
  const idleReaperStop = stopTerminalIdleReaper;
  stopTerminalIdleReaper = null;
  await attempt(() => idleReaperStop?.());
  const updateChecksStop = stopUpdateChecks;
  stopUpdateChecks = null;
  await attempt(() => updateChecksStop?.());
  // Before the runtime connections close, so each vendor, MCP and terminal
  // session gets a real close rather than a dropped socket, and no vendor
  // process outlives the hub.
  failures.push(
    ...(await closeSessions([
      () => externalSessionManager.reapAll('hub-restarted'),
      closeAllMcpClients,
      () => terminalSessionService.closeAll(),
    ]))
  );
  await attempt(flushObservabilitySnapshot);
  const elapsedMs = performance.now() - startedAt;
  await closeRuntimes(
    shutdownRuntimeConnections,
    Math.max(0, SHUTDOWN_BUDGET_MS - FINAL_CLEANUP_MS - elapsedMs)
  );
  // After the connections close, so a scope withdrawn while they closed is still reaped.
  const scopeReapsStop = stopRuntimeScopeReaps;
  stopRuntimeScopeReaps = null;
  await attempt(() => scopeReapsStop?.());
  const httpStopError = await httpStopped;
  if (httpStopError) failures.push(httpStopError);
  // Keyed turns can outlive their HTTP acknowledgements and still write receipts.
  let writersMayBeLive = httpStopError !== undefined;
  if (!writersMayBeLive) {
    try {
      await drainProductOperationWork();
    } catch (error) {
      writersMayBeLive = true;
      failures.push(error);
    }
  }
  await attempt(removeState);
  // A failed drain does not prove writers settled. Retain the database and
  // capture ownership until the process exits, rather than unlock live data.
  if (!writersMayBeLive) {
    await attempt(closeDb);
    // The lock must go even when the database close failed: it only guards data this process
    // no longer writes, and `closeDb` has already dropped its connection.
    const release = releaseCaptureLock;
    releaseCaptureLock = undefined;
    await attempt(() => release?.());
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'Server shutdown had several failures.');
}

/** Gate new traffic now; keep a drain failure observable after resource cleanup. */
async function drainHttp(): Promise<Error | undefined> {
  try {
    if (app.server) await app.stop();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error('HTTP shutdown failed.', { cause: error });
  }
}

function registerShutdown(stop: ServerHandle['stop']): void {
  // Signals and API restarts share the handle's shutdown, including a drain
  // already started by a caller of ServerHandle.stop.
  registerShutdownHandler(stop);
  const shutdown = (signal: 'SIGINT' | 'SIGTERM'): void => {
    if (signal === 'SIGINT') {
      console.warn('\n[api] Shutting down...');
    }
    requestShutdown();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
