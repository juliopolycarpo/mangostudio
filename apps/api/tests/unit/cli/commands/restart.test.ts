import { describe, expect, it } from 'bun:test';

import { type RestartDeps, runRestart } from '../../../../src/cli/commands/restart';
import { CliError } from '../../../../src/cli/errors';
import { confirmsHealthy } from '../../../../src/cli/health';
import type { ServerState } from '../../../../src/lib/server-state';
import { FakeHubShutdown } from '../../../support/mocks/fake-hub-shutdown';
import { FakeProcessController } from '../../../support/mocks/fake-process-controller';
import {
  FakeServiceManager,
  installedAndRunning,
} from '../../../support/mocks/fake-service-manager';

const DETACHED: ServerState = {
  pid: 42,
  port: 3001,
  host: '0.0.0.0',
  startedAt: 0,
  logFile: '/home/test/.mango/logs/server-1.log',
  version: 't',
};
const SERVICE: ServerState = { ...DETACHED, service: 'mangostudio.service' };
const FOREGROUND: ServerState = { ...DETACHED, logFile: '' };

const noop = (): Promise<void> => Promise.resolve();

function baseDeps(overrides: Partial<RestartDeps> = {}) {
  const lines: string[] = [];
  const manager = new FakeServiceManager();
  let now = 0;
  const deps: Partial<RestartDeps> = {
    manager,
    controller: new FakeProcessController(),
    readState: () => Promise.resolve(null),
    removeState: noop,
    spawnDetached: () => Promise.resolve({ pid: 43, port: 3001, logFile: '/x.log' }),
    confirmsHealthy: () => Promise.resolve(true),
    // Hermetic by default: the real one probes this process's own install
    // origin, so leaving it out would make these cases read the host env.
    launcherPath: () => undefined,
    // Hermetic by default: the real check runs the launcher with --version.
    readTargetVersion: () => Promise.resolve('0.1.2'),
    // Hermetic by default: win32 would ask the hub over loopback and print a notice.
    platform: 'linux',
    log: (msg) => lines.push(msg),
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    ...overrides,
  };
  return { deps, lines, manager };
}

describe('runRestart', () => {
  it('leaves the running hub alone when the configuration cannot be loaded', async () => {
    const controller = new FakeProcessController([42]);
    const { deps, manager } = baseDeps({
      controller,
      readState: () => Promise.resolve(DETACHED),
      assertConfig: () => {
        throw new CliError('Cannot parse config file /home/test/.mango/config.toml');
      },
    });

    await expect(runRestart(deps)).rejects.toThrow(/Cannot parse config file/);

    expect(controller.terminated).toEqual([]);
    expect(manager.calls).not.toContain('restart');
    expect(manager.calls).not.toContain('start');
  });

  it('stops a detached instance and respawns it waiting on the old pid', async () => {
    const controller = new FakeProcessController([42]);
    const spawned: unknown[] = [];
    const { deps, lines } = baseDeps({
      controller,
      readState: () => Promise.resolve(DETACHED),
      sleep: () => {
        controller.die(42);
        return Promise.resolve();
      },
      spawnDetached: (port, host, _deps, options) => {
        spawned.push([port, host, options]);
        return Promise.resolve({ pid: 43, port, logFile: '/x.log' });
      },
    });
    await runRestart(deps);
    expect(controller.terminated).toEqual([42]);
    expect(spawned).toEqual([[3001, '0.0.0.0', { waitForPid: 42 }]]);
    expect(lines[0]).toBe('MangoStudio restarted (PID 43, http://localhost:3001).');
  });

  it('on win32 asks the hub to stop itself before respawning, and never terminates it', async () => {
    const controller = new FakeProcessController([42]);
    const hub = new FakeHubShutdown({ accepted: true });
    const { deps, lines } = baseDeps({
      controller,
      platform: 'win32',
      requestShutdown: hub.request,
      readState: () => Promise.resolve({ ...DETACHED, controlToken: 'control-token-restart' }),
      sleep: () => {
        controller.die(42);
        return Promise.resolve();
      },
    });

    await runRestart(deps);

    expect(hub.requested.map((state) => state.pid)).toEqual([42]);
    expect(controller.terminated).toEqual([]);
    expect(lines[0]).toBe('MangoStudio restarted (PID 43, http://localhost:3001).');
  });

  it('on win32 says it fell back to terminate when the hub refuses the request', async () => {
    const controller = new FakeProcessController([42]);
    const hub = new FakeHubShutdown({ accepted: false, reason: 'the hub answered HTTP 401' });
    const { deps, lines } = baseDeps({
      controller,
      platform: 'win32',
      requestShutdown: hub.request,
      readState: () => Promise.resolve({ ...DETACHED, controlToken: 'control-token-restart' }),
      sleep: () => {
        if (controller.terminated.length > 0) controller.die(42);
        return Promise.resolve();
      },
    });

    await runRestart(deps);

    expect(controller.terminated).toEqual([42]);
    expect(lines[0]).toContain('the hub answered HTTP 401');
  });

  it('respawns through the installer pointer when the executable resolves to it', async () => {
    const controller = new FakeProcessController([42]);
    const spawned: unknown[] = [];
    const { deps } = baseDeps({
      controller,
      readState: () => Promise.resolve(DETACHED),
      sleep: () => {
        controller.die(42);
        return Promise.resolve();
      },
      spawnDetached: (port, _host, _deps, options) => {
        spawned.push(options);
        return Promise.resolve({ pid: 43, port, logFile: '/x.log' });
      },
      executable: () => ({ pointer: 'current', argv: ['/mango/dist/current/mangostudio'] }),
    });
    await runRestart(deps);
    expect(spawned).toEqual([{ waitForPid: 42, executable: ['/mango/dist/current/mangostudio'] }]);
  });

  it('respawns through the package manager launcher when the origin records one', async () => {
    const controller = new FakeProcessController([42]);
    const spawned: unknown[] = [];
    const { deps } = baseDeps({
      controller,
      readState: () => Promise.resolve(DETACHED),
      sleep: () => {
        controller.die(42);
        return Promise.resolve();
      },
      spawnDetached: (port, _host, _deps, options) => {
        spawned.push(options);
        return Promise.resolve({ pid: 43, port, logFile: '/x.log' });
      },
      executable: () => ({ pointer: 'versioned', argv: ['/home/j/.mango/dist/0.1.0/mangostudio'] }),
      launcherPath: () => '/home/j/.cargo/bin/mangostudio',
    });

    await runRestart(deps);

    expect(spawned).toEqual([{ waitForPid: 42, executable: ['/home/j/.cargo/bin/mangostudio'] }]);
  });

  it('leaves the running hub alone when the launcher cannot run', async () => {
    const controller = new FakeProcessController([42]);
    const checked: (readonly string[])[] = [];
    let spawns = 0;
    const { deps } = baseDeps({
      controller,
      readState: () => Promise.resolve(DETACHED),
      spawnDetached: () => {
        spawns += 1;
        return Promise.resolve({ pid: 43, port: 3001, logFile: '/x.log' });
      },
      executable: () => ({ pointer: 'versioned', argv: ['/opt/homebrew/Cellar/x/mangostudio'] }),
      launcherPath: () => '/opt/homebrew/bin/mangostudio',
      readTargetVersion: (argv) => {
        checked.push(argv);
        return Promise.reject(
          new Error('Cannot run "/opt/homebrew/bin/mangostudio --version" (exited with code 1)')
        );
      },
    });

    await expect(runRestart(deps)).rejects.toThrow('exited with code 1');

    expect(checked).toEqual([['/opt/homebrew/bin/mangostudio']]);
    expect({ terminated: controller.terminated, spawns }).toEqual({ terminated: [], spawns: 0 });
  });

  it('bounces a service-managed instance through the supervisor and waits for the successor', async () => {
    const controller = new FakeProcessController([42]);
    let reads = 0;
    const { deps, lines, manager } = baseDeps({
      controller,
      readState: () => {
        reads += 1;
        if (reads < 3) return Promise.resolve(SERVICE);
        controller.die(42);
        return Promise.resolve({ ...SERVICE, pid: 77 });
      },
    });
    controller.die(77);
    const alive = new FakeProcessController([42, 77]);
    deps.controller = alive;
    await runRestart(deps);
    expect(manager.calls).toEqual(['restart']);
    expect(lines).toEqual([
      'Restart requested through mangostudio.service.',
      'MangoStudio restarted (PID 77, http://localhost:3001).',
    ]);
  });

  describe('when the stale unit cannot be moved onto the launcher', () => {
    const STALE = '/home/linuxbrew/.linuxbrew/Cellar/mangostudio/0.1.1/libexec/mangostudio';
    const LAUNCHER = '/home/linuxbrew/.linuxbrew/bin/mangostudio';

    /** Deps for a unit that records `STALE` and a supervisor that refuses only the rewrite. */
    function staleUnitDeps(overrides: Partial<RestartDeps>) {
      const made = baseDeps({
        launcherPath: () => LAUNCHER,
        pathExists: () => true,
        ...overrides,
      });
      made.manager.setStatus({ ...installedAndRunning(), execPath: STALE });
      made.manager.restartRetargetedFailWith = new Error('Permission denied writing the unit');
      return made;
    }

    // A retarget is an upgrade nicety. Letting its failure end the command left
    // the operator with a stopped hub and no way to restart it from the CLI.
    it('still restarts a running service as installed and names the repair', async () => {
      const controller = new FakeProcessController([42, 77]);
      let reads = 0;
      const { deps, lines, manager } = staleUnitDeps({
        controller,
        readState: () => {
          reads += 1;
          return Promise.resolve(reads < 3 ? SERVICE : { ...SERVICE, pid: 77 });
        },
      });

      await runRestart(deps);

      expect(manager.calls).toEqual(['status', 'restartRetargeted', 'restart']);
      const warning = lines.find((line) => line.includes('mangostudio service install'));
      expect(warning).toContain(STALE);
      expect(warning).toContain('Permission denied writing the unit');
      expect(lines.at(-1)).toBe('MangoStudio restarted (PID 77, http://localhost:3001).');
    });

    it('still starts a stopped service as installed and names the repair', async () => {
      let first = true;
      const { deps, lines, manager } = staleUnitDeps({
        controller: new FakeProcessController([77]),
        readState: () => {
          if (!first) return Promise.resolve({ ...SERVICE, pid: 77 });
          first = false;
          return Promise.resolve(null);
        },
      });
      manager.setStatus({ running: false });

      await runRestart(deps);

      expect(manager.calls).toEqual(['status', 'status', 'restartRetargeted', 'start']);
      expect(lines.find((line) => line.includes('mangostudio service install'))).toContain(STALE);
      expect(lines.at(-1)).toContain('started through mangostudio.service (PID 77');
    });
  });

  // On launchd this command is what a one-shot helper agent runs. Its last act
  // removes that agent, since a plist left in LaunchAgents would run it again.
  describe('cleaning up the launchd retarget helper', () => {
    it('removes the helper once the service is back', async () => {
      const { deps, manager } = baseDeps({
        controller: new FakeProcessController([42, 77]),
        readState: (() => {
          let reads = 0;
          return () => {
            reads += 1;
            return Promise.resolve(reads < 3 ? SERVICE : { ...SERVICE, pid: 77 });
          };
        })(),
      });

      await runRestart(deps);

      expect(manager.retargetHelperRemovals).toBe(1);
    });

    it('removes it when the service does not come back, so the failure is not run again at login', async () => {
      const { deps, manager } = baseDeps({
        controller: new FakeProcessController([42]),
        readState: () => Promise.resolve(SERVICE),
      });

      await expect(runRestart(deps)).rejects.toThrow(/did not come back/);

      expect(manager.retargetHelperRemovals).toBe(1);
    });

    it('does not let a failed removal hide the restart result', async () => {
      const { deps, manager, lines } = baseDeps({
        controller: new FakeProcessController([42, 77]),
        readState: (() => {
          let reads = 0;
          return () => {
            reads += 1;
            return Promise.resolve(reads < 3 ? SERVICE : { ...SERVICE, pid: 77 });
          };
        })(),
      });
      manager.removeRetargetHelper = () => Promise.reject(new Error('bootout refused'));

      await runRestart(deps);

      expect(lines.at(-1)).toBe('MangoStudio restarted (PID 77, http://localhost:3001).');
    });
  });

  it('refuses a foreground instance and says where to restart it', async () => {
    const { deps } = baseDeps({
      controller: new FakeProcessController([42]),
      readState: () => Promise.resolve(FOREGROUND),
    });
    await expect(runRestart(deps)).rejects.toThrow(/started in the foreground \(PID 42\)/);
  });

  // On Windows a running task without a hub waits to start a failed one again, and ignores a start.
  // Elsewhere it is a hub that is still starting, which a restart would only set back.
  it.each([
    ['linux', false, 'start'],
    ['linux', true, 'start'],
    ['win32', false, 'start'],
    ['win32', true, 'restart'],
  ] as const)(
    'without a hub on %s, with running %p, asks for a %s',
    async (platform, running, verb) => {
      const { deps, lines, manager } = baseDeps({
        controller: new FakeProcessController([77]),
        readState: () => Promise.resolve({ ...SERVICE, pid: 77 }),
      });
      manager.setStatus({ ...installedAndRunning(), running });
      deps.platform = platform;
      let first = true;
      deps.readState = () => {
        if (first) {
          first = false;
          return Promise.resolve(null);
        }
        return Promise.resolve({ ...SERVICE, pid: 77 });
      };
      await runRestart(deps);
      expect(manager.calls).toEqual(['status', verb]);
      expect(lines[0]).toContain('started through mangostudio.service (PID 77');
    }
  );

  it('explains what to do when nothing runs and no service is installed', async () => {
    const { deps } = baseDeps();
    await expect(runRestart(deps)).rejects.toThrow(/No running instance to restart/);
  });

  it('advises only a detached hub where no service manager exists', async () => {
    const { deps, manager } = baseDeps();
    manager.setStatus({
      ...installedAndRunning(),
      platform: 'unsupported',
      installed: false,
      running: false,
      error: 'systemd is not available',
      errorCode: 'no-systemd',
    });
    await expect(runRestart(deps)).rejects.toThrow(
      /^No running instance to restart\. Start one with "mangostudio serve -d"\.$/
    );
  });

  it('gives the reason when the service cannot be looked up, and starts nothing', async () => {
    const { deps, manager } = baseDeps();
    manager.setStatus({
      ...installedAndRunning(),
      installed: false,
      running: false,
      error: 'the scheduler does not answer',
    });
    await expect(runRestart(deps)).rejects.toThrow(
      'Could not check whether the service is installed: the scheduler does not answer'
    );
    expect(manager.calls).toEqual(['status']);
  });

  it('gives up when the successor never becomes healthy', async () => {
    const { deps } = baseDeps({
      controller: new FakeProcessController([42]),
      readState: () => Promise.resolve(SERVICE),
    });
    await expect(runRestart(deps)).rejects.toThrow(/did not come back within 35\.5s/);
  });

  it('accepts a LAN-bound successor the health probe cannot reach', async () => {
    const LAN = { ...SERVICE, host: '192.168.1.20' };
    const controller = new FakeProcessController([42, 77]);
    let reads = 0;
    const { deps, lines } = baseDeps({
      controller,
      readState: () => {
        reads += 1;
        if (reads < 3) return Promise.resolve(LAN);
        controller.die(42);
        return Promise.resolve({ ...LAN, pid: 77 });
      },
      // The real one, not a stub: `probeHealth` answers `false` for a host that
      // is neither loopback nor bind-all — it refuses to fetch it rather than
      // measuring anything — so gating on it burned the whole budget on a
      // successor that was serving fine. `confirmsHealthy` is what knows the
      // difference, and returns here without touching the network.
      confirmsHealthy,
    });

    await runRestart(deps);

    expect(lines.at(-1)).toContain('PID 77');
  });
});
