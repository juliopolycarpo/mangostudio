/**
 * `serve` command: start the server in the foreground, or detached with -d.
 * Enforces a single running instance before doing any work.
 */

import { displayHost, getConfig } from '../../lib/config';
import { isLoopback } from '../../lib/ip-address';
import { isStateLeftBehind, readState, removeState } from '../../lib/server-state';
import { createHubServiceManager } from '../../modules/machine/application/hub-service';
import { HUB_SERVICE_UNIT_ENV } from '../../modules/machine/domain/hub-service-identity';
import { assertValidPort, type ServeArgs } from '../args';
import { ensureServeAuthSecret } from '../auth-secret-setup';
import { spawnDetached } from '../detach';
import { CliError } from '../errors';
import { writeLine } from '../output';
import { createProcessController, type ProcessController } from '../process-control';
import { waitForPredecessor } from '../restart-handshake';
import { assertServeConfig } from '../serve-config-guard';

export interface ServeDeps {
  controller: ProcessController;
  readState: typeof readState;
  removeState: typeof removeState;
  log: (msg: string) => void;
  spawnDetached: typeof spawnDetached;
  ensureAuthSecret: typeof ensureServeAuthSecret;
  /** The unit that started this process, when a supervisor did. */
  serviceUnit: string | undefined;
  waitForPredecessor: typeof waitForPredecessor;
  /** Removes a launchd retarget helper left behind by an earlier restart. */
  removeRetargetHelper: () => Promise<void>;
  /** What to say about a hub others can reach that nobody owns yet, or null. */
  unclaimedHubWarning: (host: string) => Promise<string | null>;
}

/** Start the server foreground, or in the background when detached. // Usage: await runServe({ detached: true }) */
export async function runServe(args: ServeArgs, deps: Partial<ServeDeps> = {}): Promise<void> {
  if (args.port !== undefined) {
    assertValidPort(args.port);
  }
  await ensureNotRunning(deps);
  await removeLeftoverRetargetHelper(deps);

  if (args.detached) {
    await startDetached(args, deps);
    return;
  }
  await startForeground(args, deps);
}

/**
 * Refuse to start when a live instance already holds the state file. Under a
 * service unit the live instance is usually the one this unit is replacing —
 * `service install` from the page hands over after answering — so the unit
 * waits for it to let go rather than failing and being restarted on a loop.
 */
async function ensureNotRunning(deps: Partial<ServeDeps>): Promise<void> {
  const controller = deps.controller ?? createProcessController();
  const read = deps.readState ?? readState;
  const remove = deps.removeState ?? removeState;
  const serviceUnit = deps.serviceUnit ?? process.env[HUB_SERVICE_UNIT_ENV];
  const wait = deps.waitForPredecessor ?? waitForPredecessor;

  const state = await read();
  if (!state) {
    return;
  }
  if (!(await isStateLeftBehind(state, controller))) {
    if (!serviceUnit || !(await wait(state.pid))) {
      throw new CliError(
        `Another instance is already running (PID ${state.pid}, port ${state.port}).`
      );
    }
    // The predecessor removed its own state file on the way out.
    return;
  }
  // Stale file from a crashed server, whose pid may be in use again: clear it and continue.
  await remove();
}

/**
 * A hub a supervisor starts is the one a launchd retarget helper restarted. The
 * helper removes itself when its `restart` finishes; one that never got there
 * (killed with the old hub, or a failed command) would otherwise stay in
 * LaunchAgents and run `restart` again at the next login. Best effort: a hub
 * that cannot clean up still has to serve.
 */
async function removeLeftoverRetargetHelper(deps: Partial<ServeDeps>): Promise<void> {
  if (!(deps.serviceUnit ?? process.env[HUB_SERVICE_UNIT_ENV])) return;
  const remove =
    deps.removeRetargetHelper ?? (() => createHubServiceManager().removeRetargetHelper());
  await remove().catch(() => undefined);
}

async function startDetached(args: ServeArgs, deps: Partial<ServeDeps>): Promise<void> {
  const log = deps.log ?? writeLine;
  const spawn = deps.spawnDetached ?? spawnDetached;
  await (deps.ensureAuthSecret ?? ensureServeAuthSecret)({ log });
  const config = getConfig();
  assertServeConfig();
  const { server } = config;
  const port = args.port ?? server.port;
  const host = args.host ?? server.host;

  const result = await spawn(port, host);
  log(`MangoStudio started (PID ${result.pid}, ${displayHost(host)}:${result.port}).`);
  log(`Logs: ${result.logFile}`);
  // The hub logs this too, but its log is a file nobody has open.
  const warning = await (deps.unclaimedHubWarning ?? readUnclaimedHubWarning)(host);
  if (warning) log(`WARNING: ${warning}`);
}

/** Reads the database the started hub just migrated. A failed read is no reason to fail `serve`. */
async function readUnclaimedHubWarning(host: string): Promise<string | null> {
  if (isLoopback(host)) return null;
  const [{ closeDb, getDb }, { unclaimedHubWarning }] = await Promise.all([
    import('../../db/database'),
    import('../../lib/unclaimed-hub'),
  ]);
  try {
    return await unclaimedHubWarning(host, getDb());
  } catch {
    return null;
  } finally {
    await closeDb().catch(() => undefined);
  }
}

/**
 * Run the server in this process. Sets API_PORT before the dynamic import so the
 * config singleton (read at app load) picks up a positional port override.
 */
async function startForeground(args: ServeArgs, deps: Partial<ServeDeps>): Promise<void> {
  if (args.port !== undefined) {
    process.env.API_PORT = String(args.port);
  }
  if (args.host !== undefined) {
    process.env.API_HOST = args.host;
  }
  await (deps.ensureAuthSecret ?? ensureServeAuthSecret)();
  assertServeConfig();
  const { startServer } = await import('../../server/start-server');
  await startServer({ writeStateFile: true });
}
