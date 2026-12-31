import { describe, expect, it } from 'bun:test';

import { RestartRetargetedError } from '@mangostudio/shared/machine/service';

import { isOperatorError } from '../../../../src/cli/errors';
import type { ServerState } from '../../../../src/lib/server-state';
import {
  defaultWindowsHubServiceDeps,
  endHubWithTask,
} from '../../../../src/modules/machine/application/windows-hub-service';
import { FakeProcessController } from '../../../support/mocks/fake-process-controller';
import { FakeServiceManager } from '../../../support/mocks/fake-service-manager';

const HUB_PID = 42;
const DEFINITION = { description: 'Hub', argv: ['C:\\hub.exe', 'serve'] };
const RUNNER_PID = 40;
const HUB: ServerState = {
  pid: HUB_PID,
  port: 3001,
  host: '127.0.0.1',
  startedAt: 0,
  logFile: 'C:\\Users\\me\\.mango\\logs\\service.log',
  version: '0.1.1',
  service: 'MangoStudio',
};

/** A task that is handled at once, and the hub it leaves running. */
function leftoverHub(
  options: {
    state?: ServerState | null;
    stuck?: boolean;
    /** Hubs the task started that are not on record: starting, or waiting for their predecessor. */
    unrecorded?: number[];
    /** The state that a starting hub writes while the task is being handled. */
    recordedMeanwhile?: ServerState;
    listingFails?: boolean;
    runnersFail?: boolean;
    /** The runner waits to start a failed hub again. */
    waiting?: boolean;
  } = {}
) {
  const task = new FakeServiceManager();
  const controller = new FakeProcessController([HUB_PID, ...(options.unrecorded ?? [])]);
  const events: string[] = [];
  const notices: string[] = [];
  let state = options.state === undefined ? HUB : options.state;
  let now = 0;
  const when = () => (task.calls.length > 0 ? `after ${task.calls.at(-1)}` : 'before the task');
  const service = endHubWithTask(task, {
    controller,
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    readState: () => Promise.resolve(state),
    notice: (message) => notices.push(message),
    removeState: () => {
      state = null;
      return Promise.resolve();
    },
    taskRunners: () =>
      options.runnersFail
        ? Promise.reject(new Error('no WMI'))
        : Promise.resolve(options.unrecorded ? [RUNNER_PID] : []),
    waitingRunners: () =>
      options.runnersFail
        ? Promise.reject(new Error('no WMI'))
        : Promise.resolve(options.waiting ? [RUNNER_PID] : []),
    hubsUnder: (runners) => {
      events.push(`look under ${runners.join()} ${when()}`);
      state = options.recordedMeanwhile ?? state;
      return options.listingFails
        ? Promise.reject(new Error('no WMI'))
        : Promise.resolve(options.unrecorded ?? []);
    },
    requestShutdown: (asked) => {
      events.push(`ask ${asked.pid} ${when()}`);
      if (!options.stuck) controller.die(asked.pid);
      return Promise.resolve({ accepted: true });
    },
  });
  return { notices, service, task, controller, events, now: () => now };
}

describe('defaultWindowsHubServiceDeps', () => {
  // A bare error would end the command in a stack trace, with PowerShell's XML as its message.
  it('reports a missing service as an operator error in plain text', async () => {
    const deps = defaultWindowsHubServiceDeps(() =>
      Promise.resolve({
        exitCode: 1,
        stdout: '',
        stderr:
          '#< CLIXML\r\n<Objs><S S="Error">No task named MangoStudio Hub._x000D__x000A_</S></Objs>',
      })
    );
    const error: unknown = await deps.taskRunners().catch((cause: unknown) => cause);
    expect(isOperatorError(error)).toBe(true);
    expect((error as Error).message).toBe(
      'Could not list the processes of the service (exit 1): No task named MangoStudio Hub.'
    );
  });
});

describe('endHubWithTask', () => {
  const ACTIONS = [
    ['stop', (service: ReturnType<typeof endHubWithTask>) => service.stop()],
    ['uninstall', (service: ReturnType<typeof endHubWithTask>) => service.uninstall()],
    ['restart', (service: ReturnType<typeof endHubWithTask>) => service.restart()],
    [
      'restartRetargeted',
      (service: ReturnType<typeof endHubWithTask>) => service.restartRetargeted('C:\\new.exe'),
    ],
  ] as const;

  for (const [action, act] of ACTIONS) {
    it(`${action} lets the hub leave before it handles the task`, async () => {
      const { service, controller, events } = leftoverHub();
      await act(service);
      expect(events).toEqual([`ask ${HUB_PID} before the task`]);
      expect(controller.isAlive(HUB_PID)).toBe(false);
    });
  }

  // The task counts as running while its runner waits, and a running task ignores a start.
  it('start restarts a task whose runner waits to try a failed hub again', async () => {
    const { service, task } = leftoverHub({ state: null, waiting: true });
    await service.start();
    expect(task.calls).toEqual(['restart']);
  });

  for (const [name, options] of [
    ['has its hub', {}],
    ['cannot be looked up', { runnersFail: true }],
  ] as const) {
    it(`start only starts a task whose runner ${name}`, async () => {
      const { service, task, events } = leftoverHub(options);
      await service.start();
      expect(task.calls).toEqual(['start']);
      expect(events).toEqual([]);
    });
  }

  it('leaves a hub that was not started by the service alone', async () => {
    const { service: _service, ...detached } = HUB;
    const { service, controller, events } = leftoverHub({ state: detached });
    await service.stop();
    expect(events).toEqual([]);
    expect(controller.isAlive(HUB_PID)).toBe(true);
  });

  it('sends nothing when there is no hub, or its pid now belongs to another process', async () => {
    const none = leftoverHub({ state: null });
    await none.service.stop();
    expect(none.events).toEqual([]);

    const recycled = leftoverHub({ state: { ...HUB, startToken: 'another-process' } });
    await recycled.service.stop();
    expect(recycled.events).toEqual([]);
    expect(recycled.controller.terminated).toEqual([]);
  });

  it('reports a hub that outlives its stop instead of a success', async () => {
    const { service, controller } = leftoverHub({ stuck: true });
    await expect(service.stop()).rejects.toThrow(`its hub (PID ${HUB_PID}) did not stop`);
    expect(controller.terminated).toEqual([HUB_PID]);
  });

  it('ends a hub that is still starting, which is on no record yet', async () => {
    const { service, controller, events } = leftoverHub({ state: null, unrecorded: [43] });
    await service.stop();
    // Looked for once the task can start no more.
    expect(events).toEqual([`look under ${RUNNER_PID} after stop`]);
    expect(controller.killed).toEqual([43]);
  });

  it('ends a successor that waited for the recorded hub', async () => {
    const { service, controller, events } = leftoverHub({ unrecorded: [43] });
    await service.restart();
    expect(events).toEqual([
      `ask ${HUB_PID} before the task`,
      `look under ${RUNNER_PID} after restart`,
    ]);
    expect(controller.killed).toEqual([43]);
  });

  it('ends a waiting successor before a hub that did not leave, so it cannot take the port', async () => {
    const { service, controller } = leftoverHub({ unrecorded: [HUB_PID, 43], stuck: true });
    await expect(service.restart()).rejects.toThrow('did not stop');
    expect(controller.killed).toEqual([43]);
    expect(controller.terminated).toEqual([HUB_PID]);
  });

  it('lets a hub that began to serve meanwhile leave by itself', async () => {
    const { service, controller, events } = leftoverHub({
      state: null,
      unrecorded: [41, HUB_PID],
      recordedMeanwhile: HUB,
    });
    await service.stop();
    expect(events.at(-1)).toBe(`ask ${HUB_PID} after stop`);
    expect(controller.killed).toEqual([41]);
  });

  it('does not touch the successor that a restart has just started', async () => {
    const { service, controller, events } = leftoverHub({
      unrecorded: [],
      recordedMeanwhile: { ...HUB, pid: 44 },
    });
    await service.restart();
    expect(events.join()).not.toContain('44');
    expect(controller.killed).toEqual([]);
  });

  it('ends the recorded hub even when the others cannot be listed, and says so', async () => {
    const { service, controller } = leftoverHub({ unrecorded: [43], listingFails: true });
    await expect(service.stop()).rejects.toThrow('no WMI');
    expect(controller.isAlive(HUB_PID)).toBe(false);
  });

  it('names a hub that does not stop as a failed restart, not as a failed move', async () => {
    const { service } = leftoverHub({ stuck: true });
    const failure = await service.restartRetargeted('C:\\new.exe').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RestartRetargetedError);
    expect(failure).toMatchObject({ phase: 'restart', unitMoved: true });
  });

  describe('install', () => {
    it('only registers a task that does not run', async () => {
      // Its runners cannot be listed: there may be no task yet.
      const { service, task, events } = leftoverHub({ state: null, runnersFail: true });
      await service.install(DEFINITION);
      expect(task.calls).toEqual(['status', 'install']);
      expect(events).toEqual([]);
    });

    it('replaces a running task whose hub is on no record, by the runner of the old definition', async () => {
      const { service, task, controller, events } = leftoverHub({ state: null, unrecorded: [43] });
      task.setStatus({ installed: true, running: true });
      await service.install(DEFINITION);
      expect(task.calls).toEqual(['status', 'install', 'restart']);
      expect(events).toEqual([`look under ${RUNNER_PID} after restart`]);
      expect(controller.killed).toEqual([43]);
    });

    it('registers the new definition before it asks the recorded hub to leave', async () => {
      const { service, task, events } = leftoverHub();
      task.setStatus({ installed: true, running: true });
      await service.install(DEFINITION);
      expect(events).toEqual([`ask ${HUB_PID} after install`]);
      expect(task.calls).toEqual(['status', 'install', 'restart']);
    });

    it('ends a recorded hub that lost its task, without a second start', async () => {
      const { service, task, events, controller } = leftoverHub();
      await service.install(DEFINITION);
      expect(events).toEqual([`ask ${HUB_PID} after install`]);
      expect(controller.isAlive(HUB_PID)).toBe(false);
      expect(task.calls).toEqual(['status', 'install']);
    });

    it('does not ask the hub that runs the install itself', async () => {
      const { service, task, events } = leftoverHub({ state: { ...HUB, pid: process.pid } });
      await service.install(DEFINITION);
      expect(events).toEqual([]);
      expect(task.calls).toEqual(['status', 'install']);
    });

    it('keeps the hub when the new definition cannot be registered', async () => {
      const { service, task, controller, events } = leftoverHub();
      task.installFailWith = new Error('Access is denied');
      await expect(service.install(DEFINITION)).rejects.toThrow('Access is denied');
      expect(events).toEqual([]);
      expect(controller.isAlive(HUB_PID)).toBe(true);
    });

    it('changes nothing when the state of the task cannot be read', async () => {
      const { service, task } = leftoverHub();
      task.setStatus({ error: 'Get-ScheduledTask failed (exit 1)' });
      await expect(service.install(DEFINITION)).rejects.toThrow('Get-ScheduledTask failed');
      expect(task.calls).toEqual(['status']);
    });
  });

  it('says once that a hub is ended with work unfinished', async () => {
    const { service, notices } = leftoverHub({ stuck: true });
    await service.stop().catch(() => undefined);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`(PID ${HUB_PID}) did not shut down by itself: it did not exit`);
  });

  it('says that a hub is ended which began to serve meanwhile and does not leave', async () => {
    const { service, notices } = leftoverHub({
      state: null,
      unrecorded: [HUB_PID],
      recordedMeanwhile: HUB,
      stuck: true,
    });
    await service.stop().catch(() => undefined);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`${HUB_PID}`);
  });

  it('reports a task that could not be handled', async () => {
    const { service, task } = leftoverHub();
    task.failWith = new Error('Access is denied');
    await expect(service.restart()).rejects.toThrow('Access is denied');
  });

  it('touches neither the task nor the hub when the processes cannot be listed', async () => {
    const { service, task, controller, events } = leftoverHub({ runnersFail: true });
    await expect(service.stop()).rejects.toThrow('no WMI');
    expect(task.calls).toEqual([]);
    expect(events).toEqual([]);
    expect(controller.isAlive(HUB_PID)).toBe(true);
  });
});
