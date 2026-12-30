/**
 * The hub's Scheduled Task, with the hub it runs. Task Scheduler ends only the
 * hidden PowerShell the task started: the hub under it lives on, keeps the port
 * and the state file, and a successor waits for it in vain. systemd and launchd
 * end the hub themselves, so this is for Windows alone.
 */

import {
  RestartRetargetedError,
  type UserServiceManager,
} from '@mangostudio/shared/machine/service';

import {
  createProcessController,
  HUB_SHUTDOWN_WAIT_MS,
  STOP_POLL_INTERVAL_MS,
  type StopDeps,
  stopPidOrThrow,
} from '../../../cli/process-control';
import { sleep } from '../../../cli/sleep';
import { classifyStateProcess, readState, type ServerState } from '../../../lib/server-state';
import { requestShutdown } from '../../../server/shutdown-request';

/** How long a hub that has just been started may take to record itself. */
const HUB_BOOT_WAIT_MS = 20_000;

export interface WindowsHubServiceDeps extends StopDeps {
  readonly readState: typeof readState;
  /** This process, which cannot wait for itself to go. */
  readonly pid: number;
  /** Ends this process once its work is done. */
  readonly shutdown: () => void;
}

/**
 * Makes `stop`, `uninstall` and both restarts end the hub the service was running.
 *
 * The task goes first, so Task Scheduler does not read the hub's end as a failure to retry. A
 * restart also starts the new hub first: under a service, `serve` waits for its predecessor for
 * longer than a stop can take. That order is what lets a hub restart its own task.
 * // Usage: endHubWithTask(createUserServiceManager(HUB_SERVICE_IDENTITY))
 */
export function endHubWithTask(
  task: UserServiceManager,
  deps: WindowsHubServiceDeps = {
    controller: createProcessController(),
    now: Date.now,
    sleep,
    readState,
    pid: process.pid,
    shutdown: requestShutdown,
    notice: (message) => process.stderr.write(`mangostudio: ${message}\n`),
  }
): UserServiceManager {
  const thenEndHub = async <T>(act: () => Promise<T>): Promise<T> => {
    // Read before the act: a successor writes its own state once it serves.
    const state = await recordedHub(task, deps);
    const result = await act();
    if (state?.service) await endHub(state, deps);
    return result;
  };
  return {
    ...task,
    stop: () => thenEndHub(() => task.stop()),
    uninstall: () => thenEndHub(() => task.uninstall()),
    restart: () => thenEndHub(() => task.restart()),
    restartRetargeted: async (program) => {
      let unitMoved = false;
      try {
        return await thenEndHub(async () => (unitMoved = await task.restartRetargeted(program)));
      } catch (cause) {
        if (cause instanceof RestartRetargetedError) throw cause;
        // The new hub is already waiting, so the caller must not restart the task again.
        throw new RestartRetargetedError({ phase: 'restart', program, unitMoved, cause });
      }
    },
  };
}

/**
 * The live hub on record. A hub records itself only once it listens, so while the task runs and
 * none is on record, one is starting: without the wait it would outlive its task unseen.
 */
async function recordedHub(
  task: UserServiceManager,
  deps: WindowsHubServiceDeps
): Promise<ServerState | null> {
  const read = async (): Promise<ServerState | null> => {
    const state = await deps.readState();
    return state && (await classifyStateProcess(state, deps.controller)) !== 'stale' ? state : null;
  };
  const deadline = deps.now() + HUB_BOOT_WAIT_MS;
  let state = await read();
  if (state || !(await task.status()).running) return state;
  while (!state && deps.now() < deadline) {
    await deps.sleep(STOP_POLL_INTERVAL_MS);
    state = await read();
  }
  return state;
}

async function endHub(state: ServerState, deps: WindowsHubServiceDeps): Promise<void> {
  if (state.pid === deps.pid) {
    deps.shutdown();
    return;
  }
  if ((await classifyStateProcess(state, deps.controller)) === 'stale') return;
  await stopPidOrThrow(
    { ...deps, platform: 'win32' },
    state,
    `The service's task was handled, but its hub (PID ${state.pid}) did not stop within ${HUB_SHUTDOWN_WAIT_MS / 1000}s. Run "mangostudio killserver".`
  );
}
