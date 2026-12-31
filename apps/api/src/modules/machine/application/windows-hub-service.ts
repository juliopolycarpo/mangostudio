/**
 * The hub's Scheduled Task, with the hub it runs. Stopping a task never lets
 * the hub finish its work: Windows 11 kills everything the task started, and
 * Windows Server only the hidden PowerShell, so that the hub under it lives on,
 * keeps the port and the state file, and a successor waits for it in vain.
 * systemd and launchd stop the hub themselves, so this is for Windows alone.
 */

import {
  decodeClixml,
  powershellArgv,
  RestartRetargetedError,
  type UserServiceDefinition,
  type UserServiceExecDeps,
  type UserServiceManager,
} from '@mangostudio/shared/machine/service';
import { RuntimeServiceManagementError } from '@mangostudio/shared/runtime-contract';

import { requestHubShutdown, SHUTDOWN_REQUEST_TIMEOUT_MS } from '../../../cli/hub-shutdown-request';
import {
  createProcessController,
  HUB_SHUTDOWN_WAIT_MS,
  type HubTerminationDeps,
  STOP_POLL_INTERVAL_MS,
  stopPidOrThrow,
  waitForExit,
} from '../../../cli/process-control';
import { sleep } from '../../../cli/sleep';
import { classifyStateProcess, readState, type ServerState } from '../../../lib/server-state';
import { HUB_SERVICE_IDENTITY } from '../domain/hub-service-identity';

export interface WindowsHubServiceDeps extends HubTerminationDeps {
  readonly readState: typeof readState;
  /** Pids of the PowerShell processes that run the task now. */
  readonly taskRunners: () => Promise<number[]>;
  /** Pids of those among them that wait to start a failed hub again: no hub runs under them. */
  readonly waitingRunners: () => Promise<number[]>;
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
      throw new RuntimeServiceManagementError(
        'runtime_service_unsupported',
        `Could not list the processes of the service (exit ${result.exitCode}): ${decodeClixml(result.stderr).trim()}`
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
    waitingRunners: () => pids(renderWaitingRunnersScript(RUNNER_START_ALLOWANCE_S)),
    hubsUnder: (runners) => pids(renderHubsUnderScript(runners)),
  };
}

/**
 * A runner's command line carries the task's own arguments, which no other process has. Fails when
 * the task does not exist, so that nothing is asked to leave for a service that cannot come back.
 */
const TASK_RUNNERS_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  `$task = Get-ScheduledTask -TaskName '${HUB_SERVICE_IDENTITY.taskName}'`,
  '$arguments = [string]@($task.Actions)[0].Arguments',
  `Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $arguments -and $_.CommandLine -and $_.CommandLine.Contains($arguments) }`,
].join('\n');

const TASK_RUNNERS_SCRIPT = `${TASK_RUNNERS_QUERY} | ForEach-Object { $_.ProcessId }`;

/** How old a runner is before it can count as waiting: until then it may not have launched the hub yet. */
const RUNNER_START_ALLOWANCE_S = 20;

/**
 * A runner launches the hub, or a package manager's launcher for it, as its own child; its console
 * host is no hub. Exported for the test that runs it against real processes.
 * // Usage: powershellArgv(renderWaitingRunnersScript(20))
 */
export function renderWaitingRunnersScript(startAllowanceSeconds: number): string {
  return [
    `${TASK_RUNNERS_QUERY} | Where-Object { $_.CreationDate -lt (Get-Date).AddSeconds(-${startAllowanceSeconds}) } | ForEach-Object {`,
    '  $runner = $_.ProcessId',
    `  if (@(Get-CimInstance Win32_Process -Filter "ParentProcessId = $runner AND Name <> 'conhost.exe'").Count -eq 0) { $runner }`,
    '}',
  ].join('\n');
}

/**
 * The last `serve` in each line below the runners, which is the hub: a package manager's launcher
 * between them ends with it. What a hub itself started, such as a terminal this command may run
 * in, does not count. A process keeps its parent's pid after the parent is gone.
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
    '$seen | Where-Object { @($serving.ParentProcessId) -notcontains $_ }',
  ].join('\n');
}

/**
 * Makes `stop`, `uninstall`, both restarts and an install over a running service end the hub that
 * the service was running, and `start` try a failed hub again at once.
 *
 * The hub is asked to leave first, while its task still runs: on Windows 11, stopping the task kills
 * it with its work unfinished. The caller is the CLI: under this service, the page refuses to
 * restart, upgrade or remove the hub. Only an install can come from the hub on record, when its
 * task is gone; the page then ends that hub itself, once it has answered.
 * // Usage: endHubWithTask(manager, defaultWindowsHubServiceDeps(exec))
 */
export function endHubWithTask(
  task: UserServiceManager,
  deps: WindowsHubServiceDeps
): UserServiceManager {
  const replaceHubs = async <T>(
    recorded: ServerState | null,
    runners: readonly number[],
    act: () => Promise<T>
  ): Promise<T> => {
    if (recorded) await letHubLeave(recorded, deps);
    const result = await act();
    await endHubs(recorded, runners, deps);
    return result;
  };
  const withoutOldHubs = async <T>(act: () => Promise<T>): Promise<T> => {
    // Read before the act, which may start a successor with a runner and a state of its own.
    const [recorded, runners] = await Promise.all([recordedHub(deps), deps.taskRunners()]);
    return await replaceHubs(recorded, runners, act);
  };
  /**
   * A task that already runs ignores the start of the new definition, also while it has no hub: it
   * waits for its next try, or its hub waits for another instance to go. Its runner is only found
   * by the arguments it was started with, so it is looked up before they are replaced.
   */
  const install = async (definition: UserServiceDefinition): Promise<void> => {
    const [recorded, status] = await Promise.all([recordedHub(deps), task.status()]);
    if (status.error)
      throw new RuntimeServiceManagementError('runtime_service_unsupported', status.error);
    const runners = status.running ? await deps.taskRunners() : [];
    await task.install(definition);
    if (status.running) {
      await replaceHubs(recorded, runners, () => task.restart());
    } else if (recorded && recorded.pid !== process.pid) {
      // Its task is gone or was stopped without it. The new one runs already and waits for it.
      await replaceHubs(recorded, runners, () => Promise.resolve());
    }
  };
  return {
    ...task,
    install,
    // A runner that waits for its next try keeps the task running, and a running task ignores a
    // start. Without a list of processes there is nothing to go by, and the task answers itself.
    start: async () => {
      const waiting = await deps.waitingRunners().catch(() => []);
      await (waiting.length > 0 ? withoutOldHubs(() => task.restart()) : task.start());
    },
    stop: () => withoutOldHubs(() => task.stop()),
    uninstall: () => withoutOldHubs(() => task.uninstall()),
    restart: () => withoutOldHubs(() => task.restart()),
    restartRetargeted: async (program) => {
      let unitMoved = false;
      try {
        return await withoutOldHubs(
          async () => (unitMoved = await task.restartRetargeted(program))
        );
      } catch (cause) {
        if (cause instanceof RestartRetargetedError) throw cause;
        // The new hub is already waiting, so the caller must not restart the task again.
        throw new RestartRetargetedError({ phase: 'restart', program, unitMoved, cause });
      }
    },
  };
}

/** The hub on record, when a service started it. */
async function recordedHub(deps: WindowsHubServiceDeps): Promise<ServerState | null> {
  const state = await deps.readState();
  return state?.service ? state : null;
}

/** Asks the hub to shut down and waits for it. Says so when the hub will be ended instead. */
async function letHubLeave(state: ServerState, deps: WindowsHubServiceDeps): Promise<void> {
  if ((await classifyStateProcess(state, deps.controller)) !== 'hub') return;
  const answer = await (deps.requestShutdown ?? requestHubShutdown)(state, {
    timeoutMs: SHUTDOWN_REQUEST_TIMEOUT_MS,
  });
  const left =
    answer.accepted &&
    (await waitForExit(deps.controller, state.pid, {
      timeoutMs: HUB_SHUTDOWN_WAIT_MS,
      intervalMs: STOP_POLL_INTERVAL_MS,
      now: deps.now,
      sleep: deps.sleep,
    }));
  if (left) return;
  const reason = answer.accepted
    ? `it did not exit within ${HUB_SHUTDOWN_WAIT_MS / 1000}s`
    : answer.reason;
  deps.notice?.(
    `MangoStudio (PID ${state.pid}) did not shut down by itself: ${reason}. Ending it; in-flight work is not finished.`
  );
}

/**
 * Ends the hubs of the old runners that are left, looked for now that those runners can start no more.
 *
 * Only a hub that serves has work to finish. One that is still starting, or waits for the recorded
 * hub to go, is on no record. It goes first, or it would race the new hub of a restart for the port.
 */
async function endHubs(
  recorded: ServerState | null,
  runners: readonly number[],
  deps: WindowsHubServiceDeps
): Promise<void> {
  let serving = recorded;
  try {
    const hubs = runners.length > 0 ? await deps.hubsUnder(runners) : [];
    if (!serving && hubs.length > 0) {
      // One of them may have begun to serve since.
      const state = await deps.readState();
      if (state && hubs.includes(state.pid)) serving = state;
    }
    for (const pid of hubs) if (pid !== serving?.pid) deps.controller.kill(pid);
  } finally {
    // `letHubLeave` has spoken for the recorded hub already.
    if (serving) await endRecordedHub(serving, recorded ? { ...deps, notice: undefined } : deps);
  }
}

async function endRecordedHub(state: ServerState, deps: WindowsHubServiceDeps): Promise<void> {
  if ((await classifyStateProcess(state, deps.controller)) === 'stale') return;
  await stopPidOrThrow(
    { ...deps, platform: 'win32' },
    state,
    `The service's task was handled, but its hub (PID ${state.pid}) did not stop within ${HUB_SHUTDOWN_WAIT_MS / 1000}s. Run "mangostudio killserver".`
  );
}
