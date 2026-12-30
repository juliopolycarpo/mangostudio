/**
 * The hub's Scheduled Task, with the hub it runs. Task Scheduler ends only the
 * hidden PowerShell the task started: the hub under it lives on, keeps the port
 * and the state file, and a successor waits for it in vain. systemd and launchd
 * end the hub themselves, so this is for Windows alone.
 */

import type { UserServiceManager } from '@mangostudio/shared/machine/service';

import {
  createProcessController,
  HUB_SHUTDOWN_WAIT_MS,
  type StopDeps,
  stopPidOrThrow,
} from '../../../cli/process-control';
import { sleep } from '../../../cli/sleep';
import { classifyStateProcess, readState, type ServerState } from '../../../lib/server-state';
import { requestShutdown } from '../../../server/shutdown-request';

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
  }
): UserServiceManager {
  const thenEndHub = async <T>(act: () => Promise<T>): Promise<T> => {
    // Read before the act: a successor writes its own state once it serves.
    const state = await deps.readState();
    const result = await act();
    if (state?.service) await endHub(state, deps);
    return result;
  };
  return {
    ...task,
    stop: () => thenEndHub(() => task.stop()),
    uninstall: () => thenEndHub(() => task.uninstall()),
    restart: () => thenEndHub(() => task.restart()),
    restartRetargeted: (program) => thenEndHub(() => task.restartRetargeted(program)),
  };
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
