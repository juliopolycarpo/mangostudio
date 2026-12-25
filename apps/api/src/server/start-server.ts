/**
 * Boots the MangoStudio API server: migrations, observability restore, frontend
 * wiring, port binding, single-instance state file, and graceful shutdown.
 * Shared by the foreground `serve` and the detached `__serve` startup paths.
 */

import { app } from '../app';
import { acquireCaptureLock } from '../backup/capture-lock';
import { closeDb, getDb } from '../db/database';
import { deleteExpiredSessions } from '../db/expired-sessions';
import { getBuildInfo } from '../lib/build-info';
import {
  assertValidAuthSecret,
  displayHost,
  getConfig,
  getVersion,
  isTestRuntime,
  reloadSecretEnv,
} from '../lib/config';
import { hubListenOptions } from '../lib/hub-connection-limits';
import { issueHubControlToken } from '../lib/hub-control';
import { ensureRuntimeDirs } from '../lib/mango-paths';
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
import { finishAccountDeletions } from '../modules/accounts/application/account-leftovers';
import { warmUpLibraryLocationDefaults } from '../modules/app-settings/application/app-settings-service';
import { markPrivateConfigFileKeys } from '../modules/connectors/infrastructure/secret-persistence';
import { onEnvironmentWithdrawn } from '../modules/environments/application/environment-service';
import { externalSessionManager } from '../modules/external-agents/application/external-session-manager';
import {
  reconcileExternalTurns,
  sealOrphanedExternalTurnAttempts,
} from '../modules/external-agents/application/external-turn-recovery';
import { sweepUnreferencedGeneratedImages } from '../modules/generated-images/application/reclaim-generated-images';
import { isActiveTurn } from '../modules/generation/application/active-turn-registry';
import { stopRunningReplies } from '../modules/generation/application/reply-shutdown';
import { reconcileStaleTurns } from '../modules/generation/application/turn-recovery';
import { HUB_SERVICE_UNIT_ENV } from '../modules/machine/domain/hub-service-identity';
import { drainProductOperationWork } from '../modules/operations/application/product-operation-work';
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
import { getDevFrontendDir } from './dev-frontend-dir';
import { EMBEDDED_FRONTEND_DIR, getEmbeddedFrontend } from './embedded-frontend';
import { registerFrontend } from './frontend-static';
import { startGeneratedImageSweep } from './generated-image-sweep';
import { runMigrations } from './migrations';
import type { PeriodicSweep } from './periodic-sweep';
import { subscribeRuntimeScopeReaps } from './runtime-scope-reaps';
import { registerShutdownHandler, requestShutdown } from './shutdown-request';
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
let generatedImageSweep: PeriodicSweep | null = null;
let stopTerminalIdleReaper: (() => void) | null = null;
let stopUpdateChecks: (() => void) | null = null;
let stopRuntimeScopeReaps: (() => void) | null = null;

/** Start the API server and return a handle. // Usage: await startServer({ writeStateFile: true }) */
export async function startServer(options: StartOptions = {}): Promise<ServerHandle> {
  const path = getConfig().database.path;
  if (path !== ':memory:') {
    releaseCaptureLock = await acquireCaptureLock(path);
  }
  try {
    return await startServerWithLock(options);
  } catch (error) {
    // Once listening began, in-flight writes may still be settling. Keep the
    // OS-owned lock until exit on a failed startup rather than permit capture.
    if (!app.server) {
      await releaseCaptureLock?.();
      releaseCaptureLock = undefined;
    }
    throw error;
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
  await deleteExpiredSessions(getDb());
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
  // Reclaims generated images no row references (a turn that died before it
  // recorded them, a deleted user's files). It waits for one reconcile pass
  // first: that pass folds streaming checkpoint deltas, which can be the only
  // thing naming an image, into their message rows. The first sweep runs in the
  // background; it never delays listening.
  generatedImageSweep = startGeneratedImageSweep(() => sweepUnreferencedGeneratedImages(getDb()), {
    after: staleTurnReconcileSweep.run(),
  });
  // What an account deletion could not remove before the hub stopped.
  void finishAccountDeletions(getDb());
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
    await persistState(port, host, frontendDir);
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
      console.error(`[api] Address ${host}:${port} is already in use.`);
      process.exit(1);
    }
    throw error;
  }
}

function isAddressInUse(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'EADDRINUSE';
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
    logFile: process.env.MANGO_LOG_FILE ?? '',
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
  const shown = displayHost(host);
  console.warn(`[api] MangoStudio API running on http://${shown}:${port}`);
  console.warn(`[api] Scalar UI available at http://${shown}:${port}/scalar`);
  if (devFrontend) {
    console.warn('[api] Rebuild the frontend after edits, then refresh the browser.');
  }
}

/**
 * End the running replies, flush observability, close MCP sessions and runtime
 * children, drop the state file, and close the database.
 */
async function gracefulStop(): Promise<void> {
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
  const imageSweep = generatedImageSweep;
  generatedImageSweep = null;
  await attempt(() => imageSweep?.stop());
  const idleReaperStop = stopTerminalIdleReaper;
  stopTerminalIdleReaper = null;
  await attempt(() => idleReaperStop?.());
  const updateChecksStop = stopUpdateChecks;
  stopUpdateChecks = null;
  await attempt(() => updateChecksStop?.());
  // Before the runtime connections close, so each session gets a real close
  // rather than a dropped socket, and no vendor process outlives the hub.
  await attempt(() => externalSessionManager.reapAll('hub-restarted'));
  await attempt(flushObservabilitySnapshot);
  await attempt(closeAllMcpClients);
  // Also before the runtime connections close, for the same reason: a live
  // terminal session gets a real `terminal.close` instead of the connection
  // simply dropping out from under it.
  await attempt(() => terminalSessionService.closeAll());
  try {
    await shutdownRuntimeConnections();
  } catch (error) {
    console.warn('[api] Runtime connection teardown failed during shutdown:', error);
  }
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
