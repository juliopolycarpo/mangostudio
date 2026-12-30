import { describe, expect, it } from 'bun:test';

import type { ServerState } from '../../../../src/lib/server-state';
import { endHubWithTask } from '../../../../src/modules/machine/application/windows-hub-service';
import { FakeProcessController } from '../../../support/mocks/fake-process-controller';
import { FakeServiceManager } from '../../../support/mocks/fake-service-manager';

const HUB_PID = 42;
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
function leftoverHub(options: { state?: ServerState | null; pid?: number; stuck?: boolean } = {}) {
  const task = new FakeServiceManager();
  const controller = new FakeProcessController([HUB_PID]);
  const events: string[] = [];
  let state = options.state === undefined ? HUB : options.state;
  let now = 0;
  const service = endHubWithTask(task, {
    controller,
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    readState: () => Promise.resolve(state),
    removeState: () => {
      state = null;
      return Promise.resolve();
    },
    requestShutdown: (asked) => {
      events.push(`${task.calls.at(-1)}, then ask ${asked.pid}`);
      if (!options.stuck) controller.die(asked.pid);
      return Promise.resolve({ accepted: true });
    },
    pid: options.pid ?? 7,
    shutdown: () => events.push(`${task.calls.at(-1)}, then leave`),
  });
  return { service, task, controller, events, now: () => now };
}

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
    it(`${action} handles the task first, then ends the hub it left running`, async () => {
      const { service, controller, events } = leftoverHub();
      await act(service);
      expect(events).toEqual([`${action}, then ask ${HUB_PID}`]);
      expect(controller.isAlive(HUB_PID)).toBe(false);
    });
  }

  it('lets a hub that restarts its own task leave by itself', async () => {
    const { service, controller, events } = leftoverHub({ pid: HUB_PID });
    await service.restart();
    expect(events).toEqual(['restart, then leave']);
    expect(controller.terminated).toEqual([]);
  });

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

  it('keeps the hub running when the task could not be handled', async () => {
    const { service, task, controller, events } = leftoverHub();
    task.failWith = new Error('Access is denied');
    await expect(service.restart()).rejects.toThrow('Access is denied');
    expect(events).toEqual([]);
    expect(controller.isAlive(HUB_PID)).toBe(true);
  });
});
