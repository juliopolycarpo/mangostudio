/**
 * The hub's Scheduled Task, with the hub it runs. Task Scheduler ends only the
 * hidden PowerShell the task started: the hub under it lives on, keeps the port
 * and the state file, and a successor waits for it in vain. systemd and launchd
 * end the hub themselves, so this is for Windows alone.
 */

import {
  powershellArgv,
  RestartRetargetedError,
  type UserServiceExecDeps,
  type UserServiceManager,
} from '@mangostudio/shared/machine/service';

import {
  createProcessController,
  HUB_SHUTDOWN_WAIT_MS,
  type StopDeps,
  stopPidOrThrow,
} from '../../../cli/process-control';
import { sleep } from '../../../cli/sleep';
import { classifyStateProcess, readState, type ServerState } from '../../../lib/server-state';
import { HUB_SERVICE_IDENTITY } from '../domain/hub-service-identity';

export interface WindowsHubServiceDeps extends StopDeps {
  readonly readState: typeof readState;
  /** Pids of the PowerShell processes that run the task now. */
  readonly taskRunners: () => Promise<number[]>;
  /** Pids of the hubs those runners started, also after the runners have ended. */
  readonly hubsUnder: (runners: readonly number[]) => Promise<number[]>;
}

/** The real processes. // Usage: endHubWithTask(manager, defaultWindowsHubServiceDeps(exec)) */
export function defaultWindowsHubServiceDeps(
  exec: UserServiceExecDeps['exec']
): WindowsHubServiceDeps {
  const pids = async (script: string): Promise<number[]> => {
    const result = await exec(powershellArgv(script));
    if (result.exitCode !== 0) {
      throw new Error(
        `Could not list the service's processes (exit ${result.exitCode}): ${result.stderr.trim()}`
      );
    }
    return (result.stdout.match(/\d+/g) ?? []).map(Number);
  };
  return {
    controller: createProcessController(),
    now: Date.now,
    sleep,
    readState,
    notice: (message) => process.stderr.write(`mangostudio: ${message}\n`),
    taskRunners: () => pids(TASK_RUNNERS_SCRIPT),
    hubsUnder: (runners) => pids(renderHubsUnderScript(runners)),
  };
}

/** A runner's command line carries the task's own arguments, which no other process has. */
const TASK_RUNNERS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$task = Get-ScheduledTask -TaskName '${HUB_SERVICE_IDENTITY.taskName}' -ErrorAction SilentlyContinue`,
  'if ($null -eq $task) { exit 0 }',
  '$arguments = [string]@($task.Actions)[0].Arguments',
  `Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $arguments -and $_.CommandLine -and $_.CommandLine.Contains($arguments) } | ForEach-Object { $_.ProcessId }`,
].join('\n');

/**
 * Every `serve` below the runners: the hub, and a package manager's shim between them. What a hub
 * itself started, such as a terminal this command may run in, is not one. A process keeps its
 * parent's pid after the parent is gone.
 */
function renderHubsUnderScript(runners: readonly number[]): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$parents = @(${runners.join(', ')})`,
    '$seen = @()',
    "$serving = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '\\sserve(\\s|$)' })",
    'while ($parents.Count -gt 0) {',
    '  $parents = @($serving | Where-Object { ($parents -contains $_.ParentProcessId) -and ($seen -notcontains $_.ProcessId) } | ForEach-Object { $_.ProcessId })',
    '  $seen += $parents',
    '}',
    '$seen',
  ].join('\n');
}

/**
 * Makes `stop`, `uninstall` and both restarts end the hub the service was running.
 *
 * The task goes first, so Task Scheduler does not read the hub's end as a failure to retry. A
 * restart also starts the new hub first: under a service, `serve` waits for its predecessor for
 * longer than a stop can take. The caller is always the CLI: under this service, the page refuses
 * to restart, upgrade or remove the hub.
 * // Usage: endHubWithTask(manager, defaultWindowsHubServiceDeps(exec))
 */
export function endHubWithTask(
  task: UserServiceManager,
  deps: WindowsHubServiceDeps
): UserServiceManager {
  const thenEndHubs = async <T>(act: () => Promise<T>): Promise<T> => {
    // Read before the act, which may start a successor with a runner and a state of its own.
    const [state, runners] = await Promise.all([deps.readState(), deps.taskRunners()]);
    const result = await act();
    // Looked for after it, when the old runners can start no more. A hub records itself only once
    // it serves; one that is still starting, or waiting for its predecessor, is found here alone.
    const hubs = runners.length > 0 ? await identified(await deps.hubsUnder(runners), deps) : [];
    if (state?.service) await endRecordedHub(state, deps);
    for (const hub of hubs) {
      if ((await deps.controller.startToken(hub.pid)) === hub.token) deps.controller.kill(hub.pid);
    }
    return result;
  };
  return {
    ...task,
    stop: () => thenEndHubs(() => task.stop()),
    uninstall: () => thenEndHubs(() => task.uninstall()),
    restart: () => thenEndHubs(() => task.restart()),
    restartRetargeted: async (program) => {
      let unitMoved = false;
      try {
        return await thenEndHubs(async () => (unitMoved = await task.restartRetargeted(program)));
      } catch (cause) {
        if (cause instanceof RestartRetargetedError) throw cause;
        // The new hub is already waiting, so the caller must not restart the task again.
        throw new RestartRetargetedError({ phase: 'restart', program, unitMoved, cause });
      }
    },
  };
}

/** The pids with their start tokens, so that one reused meanwhile is not ended. */
async function identified(
  pids: readonly number[],
  { controller }: WindowsHubServiceDeps
): Promise<{ pid: number; token: string }[]> {
  const hubs = await Promise.all(
    pids.map(async (pid) => ({ pid, token: await controller.startToken(pid) }))
  );
  return hubs.flatMap(({ pid, token }) => (token === undefined ? [] : [{ pid, token }]));
}

async function endRecordedHub(state: ServerState, deps: WindowsHubServiceDeps): Promise<void> {
  if ((await classifyStateProcess(state, deps.controller)) === 'stale') return;
  await stopPidOrThrow(
    { ...deps, platform: 'win32' },
    state,
    `The service's task was handled, but its hub (PID ${state.pid}) did not stop within ${HUB_SHUTDOWN_WAIT_MS / 1000}s. Run "mangostudio killserver".`
  );
}
