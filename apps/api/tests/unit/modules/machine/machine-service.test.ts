import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import {
  MACHINE_CHECK_DETAIL_MAX,
  MACHINE_CHECK_LABEL_MAX,
  MACHINE_CHECK_PARAMS_MAX,
  MACHINE_DOCTOR_CHECK_LIMIT,
  MACHINE_ERROR_MAX,
  MachineConfigWriteResponseSchema,
  MachineDoctorReportSchema,
  MachineStatusSchema,
} from '@mangostudio/shared/machine';
import { RuntimeServiceManagementError } from '@mangostudio/shared/runtime-contract';
import { USER_SERVICE_ERROR_MAX } from '@mangostudio/shared/runtime-home';
import {
  MachineUpdateStatusSchema,
  type UpdateCheck,
  type UpgradeReport,
  type UpgradeStreamEvent,
} from '@mangostudio/shared/updates';
import Value from 'typebox/value';

import { tailLines } from '../../../../src/cli/log-tail';
import type { ServerState } from '../../../../src/lib/server-state';
import { parseTomlDocument } from '../../../../src/lib/toml';
import {
  createMachineService,
  MachineActionBlockedError,
  MachineActionUnavailableError,
  type MachineServiceDeps,
  UpgradeUnavailableError,
} from '../../../../src/modules/machine/application/machine-service';
import type {
  UpgradeRunRequest,
  UpgradeService,
} from '../../../../src/modules/updates/application/upgrade-service';
import type { InstallOriginProbe } from '../../../../src/modules/updates/domain/install-origin';
import { FakeProcessController } from '../../../support/mocks/fake-process-controller';
import {
  FakeServiceManager,
  installedAndRunning,
} from '../../../support/mocks/fake-service-manager';

/**
 * Stands in for `config.toml` on disk: `read`/`write` are the two injected
 * deps `writeConfig` calls, and `write` round-trips through the real TOML
 * stringifier/parser so a test asserts against the same document a real file
 * would hold, without ever touching the filesystem.
 */
class FakeConfigFile {
  writes: Array<{ path: string; contents: string }> = [];

  constructor(
    private source = '',
    private effectiveInstallsEnabled = true
  ) {}

  read = (_path: string): string => this.source;

  write = (path: string, contents: string): void => {
    this.writes.push({ path, contents });
    this.source = contents;
  };

  reloadEffective = (): boolean => this.effectiveInstallsEnabled;

  setEffective(value: boolean): void {
    this.effectiveInstallsEnabled = value;
  }
}

const DETACHED: ServerState = {
  pid: 42,
  port: 3001,
  host: '127.0.0.1',
  startedAt: 1_000,
  logFile: '/home/j/.mango/logs/server-1.log',
  version: '0.1.1',
};
const SERVICE: ServerState = { ...DETACHED, service: 'mangostudio.service' };
const LOCAL = { clientIp: '127.0.0.1' };

class Recorder {
  readonly scheduled: Array<() => Promise<void> | void> = [];
  readonly spawned: ServerState[] = [];
  shutdowns = 0;

  async flush(): Promise<void> {
    for (const work of this.scheduled.splice(0)) await work();
  }
}

const ENVIRONMENT: ReturnType<MachineServiceDeps['environment']> = {
  platform: 'linux',
  standalone: true,
  container: false,
  serverHost: '127.0.0.1',
  serverPort: 3001,
  homeDir: '/home/j/.mango',
  logsDir: '/home/j/.mango/logs',
  configFile: '/home/j/.mango/config.toml',
  version: '0.1.1',
  hostSlotDir: '/home/j/.mango/runtime/host',
  pid: 42,
};

function makeService(
  overrides: Partial<MachineServiceDeps> = {},
  state: ServerState | null = DETACHED
) {
  const manager = new FakeServiceManager();
  const recorder = new Recorder();
  const deps: Partial<MachineServiceDeps> = {
    manager,
    controller: new FakeProcessController(state ? [state.pid] : []),
    readState: () => Promise.resolve(state),
    probeHealth: () => Promise.resolve(true),
    probeRuntimeBinary: () =>
      Promise.resolve({
        path: '/opt/mangostudio-runtime',
        present: true,
        version: '0.1.1',
        error: null,
      }),
    probeRuntimeSlots: () => Promise.resolve([]),
    collectDoctor: () =>
      Promise.resolve([
        { label: 'Config', status: 'ok', detail: 'fine' },
        { label: 'Database', status: 'warn', detail: 'slow' },
        { label: 'Frontend', status: 'fail', detail: 'gone' },
      ]),
    readLogTail: (_path, count) => Promise.resolve({ ...tailLines('a\nb\nc\n', count), offset: 6 }),
    latestLogFile: () => Promise.resolve('/home/j/.mango/logs/service.log'),
    evaluateGuard: (clientIp) =>
      clientIp === '127.0.0.1'
        ? { allowed: true, reasons: [] }
        : { allowed: false, reasons: ['client-not-loopback'] },
    environment: () => ENVIRONMENT,
    executable: () => ({ argv: ['/home/j/.mango/dist/current/mangostudio'], pointer: 'current' }),
    // Hermetic by default: the real one probes this process's own install origin.
    launcherPath: () => undefined,
    serviceLogFile: () => '/home/j/.mango/logs/service.log',
    secretPersisted: () => true,
    spawnSuccessor: (next) => {
      recorder.spawned.push(next);
    },
    shutdown: () => {
      recorder.shutdowns += 1;
    },
    schedule: (work) => {
      recorder.scheduled.push(work);
    },
    now: () => 6_000,
    env: { PATH: '/usr/bin' },
    ...overrides,
  };
  return { service: createMachineService(deps), manager, recorder };
}

describe('machineService.status', () => {
  it('assembles the shared status document for the serving process', async () => {
    const { service } = makeService();
    const status = await service.status(LOCAL);
    expect(Value.Check(MachineStatusSchema, status)).toBe(true);
    expect(status.hub).toMatchObject({ running: true, pid: 42, launch: 'detached', health: 'ok' });
    expect(status.runtimeBinary.versionMatches).toBe(true);
    expect(status.hostSlot).toEqual({
      present: false,
      profile: 'full',
      directory: '/home/j/.mango/runtime/host',
      error: null,
    });
    expect(status.actions.restart).toEqual({ available: true, command: 'mangostudio restart' });
  });

  it('reports the guard for a remote browser without hiding the rest', async () => {
    const { service } = makeService();
    const status = await service.status({ clientIp: '10.0.0.7' });
    expect(status.actions.guard.reasons).toEqual(['client-not-loopback']);
    expect(status.actions.restart.reason).toBe('guard');
    expect(status.hub.running).toBe(true);
  });

  it('says a LAN-bound hub is unprobed rather than unreachable', async () => {
    // The loopback probe refuses a host that is neither loopback nor bind-all,
    // so `false` there is "could not ask", not "did not answer".
    const { service } = makeService(
      { probeHealth: () => Promise.resolve(false), canProbeHealth: () => false },
      { ...DETACHED, pid: 99, host: '192.168.1.20' }
    );

    expect((await service.status(LOCAL)).hub.health).toBe('unprobed');
  });

  it('reports a version mismatch against the sibling runtime', async () => {
    const { service } = makeService({
      probeRuntimeBinary: () =>
        Promise.resolve({ path: '/x', present: true, version: '0.0.9', error: null }),
    });
    expect((await service.status(LOCAL)).runtimeBinary.versionMatches).toBe(false);
  });

  it('does not compare a cargo build against a development hub', async () => {
    const { service } = makeService({
      environment: () => ({
        platform: 'linux',
        standalone: false,
        container: false,
        serverHost: '127.0.0.1',
        serverPort: 3001,
        homeDir: '/home/j/.mango',
        logsDir: '/home/j/.mango/logs',
        configFile: '/home/j/.mango/config.toml',
        version: 'dev',
        hostSlotDir: '/home/j/.mango/runtime/host',
        pid: 42,
      }),
      probeRuntimeBinary: () =>
        Promise.resolve({
          path: '/repo/target/debug/x',
          present: true,
          version: '0.1.1',
          error: null,
        }),
    });
    expect((await service.status(LOCAL)).runtimeBinary.versionMatches).toBeNull();
  });
});

describe('machineService.doctor and logs', () => {
  it('counts warnings and failures', async () => {
    const { service } = makeService();
    const report = await service.doctor([]);
    expect(report).toMatchObject({ warnings: 1, failures: 1 });
    expect(report.checks).toHaveLength(3);
  });

  it('tails the recorded log, falling back to the newest file', async () => {
    const { service } = makeService();
    expect(await service.logs(2, LOCAL)).toEqual({
      file: '/home/j/.mango/logs/server-1.log',
      lines: ['b', 'c'],
      truncated: true,
    });
    const fallback = makeService({}, { ...DETACHED, logFile: '' });
    expect((await fallback.service.logs(10, LOCAL)).file).toBe('/home/j/.mango/logs/service.log');
    const none = makeService({ latestLogFile: () => Promise.resolve(null) }, null);
    expect(await none.service.logs(10, LOCAL)).toEqual({ file: null, lines: [], truncated: false });
  });
});

// Nothing that fills these fields has a length of its own: a supervisor's
// stderr, a probe's error, a doctor detail, the number of MCP rows an account
// owns. A response that overruns its own schema is answered as a 500, so the
// page would lose the whole document over one long line.
describe('machineService fits its own wire contract', () => {
  it('cuts a doctor detail, a label and the row count to what the report schema holds', async () => {
    const { service } = makeService({
      collectDoctor: () =>
        Promise.resolve(
          Array.from({ length: MACHINE_DOCTOR_CHECK_LIMIT + 5 }, () => ({
            label: 'L'.repeat(MACHINE_CHECK_LABEL_MAX + 10),
            status: 'warn' as const,
            detail: 'D'.repeat(MACHINE_CHECK_DETAIL_MAX + 10),
          }))
        ),
    });
    const report = await service.doctor([]);
    expect(Value.Check(MachineDoctorReportSchema, report)).toBe(true);
    expect(report.checks).toHaveLength(MACHINE_DOCTOR_CHECK_LIMIT);
    expect(report.checks[0]?.detail).toHaveLength(MACHINE_CHECK_DETAIL_MAX);
    expect(report.checks[0]?.label).toHaveLength(MACHINE_CHECK_LABEL_MAX);
  });

  it('cuts keyed-row params to the value and entry caps, and keeps the keys', async () => {
    const { service } = makeService({
      collectDoctor: () =>
        Promise.resolve([
          {
            label: 'Runtime binary',
            labelKey: 'core.label.runtimeBinary',
            status: 'warn' as const,
            detail: 'x',
            detailKey: 'core.detail.runtimeBinaryNoVersion',
            params: {
              path: '/opt/rt',
              reason: 'R'.repeat(MACHINE_CHECK_DETAIL_MAX + 10),
              ...Object.fromEntries(
                Array.from({ length: MACHINE_CHECK_PARAMS_MAX + 4 }, (_, index) => [
                  `extra${index}`,
                  'v',
                ])
              ),
            },
          },
        ]),
    });
    const report = await service.doctor([]);
    const [row] = report.checks;

    expect(Value.Check(MachineDoctorReportSchema, report)).toBe(true);
    expect(row?.labelKey).toBe('core.label.runtimeBinary');
    expect(row?.detailKey).toBe('core.detail.runtimeBinaryNoVersion');
    expect(Object.keys(row?.params ?? {})).toHaveLength(MACHINE_CHECK_PARAMS_MAX);
    expect(row?.params?.reason).toHaveLength(MACHINE_CHECK_DETAIL_MAX);
  });

  it('cuts a supervisor error and a probe error to what the status schema holds', async () => {
    const manager = new FakeServiceManager();
    manager.setStatus({ error: 'E'.repeat(USER_SERVICE_ERROR_MAX + 10) });
    const { service } = makeService({
      manager,
      probeRuntimeBinary: () =>
        Promise.resolve({
          path: '/opt/mangostudio-runtime',
          present: true,
          version: null,
          error: 'X'.repeat(MACHINE_ERROR_MAX + 10),
        }),
    });
    const status = await service.status(LOCAL);
    expect(Value.Check(MachineStatusSchema, status)).toBe(true);
    expect(status.service.error).toHaveLength(USER_SERVICE_ERROR_MAX);
    expect(status.runtimeBinary.error).toHaveLength(MACHINE_ERROR_MAX);
  });
});

describe('machineService.logs guard', () => {
  it('refuses the raw log to a browser that is not on this machine', async () => {
    const { service } = makeService();
    await expect(service.logs(10, { clientIp: '10.0.0.7' })).rejects.toBeInstanceOf(
      MachineActionBlockedError
    );
  });
});

describe('machineService.restart', () => {
  it('spawns a successor and shuts down after the response for a detached hub', async () => {
    const { service, recorder } = makeService();
    const response = await service.restart(LOCAL);
    expect(response.accepted).toBe(true);
    expect(recorder.spawned).toEqual([]);
    await recorder.flush();
    expect(recorder.spawned).toEqual([DETACHED]);
    expect(recorder.shutdowns).toBe(1);
  });

  it('asks the supervisor for a service-managed hub', async () => {
    const { service, manager, recorder } = makeService({}, SERVICE);
    manager.setStatus(installedAndRunning());
    const response = await service.restart(LOCAL);
    expect(response).toMatchObject({ outcome: 'restarting-service', unit: 'mangostudio.service' });
    await recorder.flush();
    expect(manager.calls).toContain('restart');
    expect(recorder.shutdowns).toBe(0);
  });

  describe('of a service whose unit still names a replaced version', () => {
    /** Homebrew's layout for the platform: the versioned path a stale unit names, and the launcher. */
    const HOMEBREW = {
      linux: {
        cellar: '/home/linuxbrew/.linuxbrew/Cellar/mangostudio/0.1.1/libexec/mangostudio',
        launcher: '/home/linuxbrew/.linuxbrew/bin/mangostudio',
      },
      darwin: {
        cellar: '/opt/homebrew/Cellar/mangostudio/0.1.1/libexec/mangostudio',
        launcher: '/opt/homebrew/bin/mangostudio',
      },
    } as const;

    /** What the supervisor was asked to do; status reads (the page's and the stale check's) are not verbs. */
    const verbs = (manager: FakeServiceManager): string[] =>
      manager.calls.filter((call) => call !== 'status');

    function staleServiceHub(
      platform: 'linux' | 'darwin',
      extra: Partial<MachineServiceDeps> = {}
    ) {
      const { cellar: CELLAR, launcher: LAUNCHER } = HOMEBREW[platform];
      const made = makeService(
        {
          environment: () => ({
            platform,
            standalone: true,
            container: false,
            serverHost: '127.0.0.1',
            serverPort: 3001,
            homeDir: '/home/j/.mango',
            logsDir: '/home/j/.mango/logs',
            configFile: '/home/j/.mango/config.toml',
            version: '0.1.1',
            hostSlotDir: '/home/j/.mango/runtime/host',
            pid: 42,
          }),
          launcherPath: () => LAUNCHER,
          pathExists: () => true,
          ...extra,
        },
        SERVICE
      );
      made.manager.setStatus({ ...installedAndRunning(), execPath: CELLAR });
      return { ...made, launcher: LAUNCHER };
    }

    // The web restart ran `manager.restart()` against the stale unit, so a hub
    // started from a Cellar entry that `brew upgrade` removed never came back.
    it('moves the unit onto the launcher as part of the restart', async () => {
      const { service, manager, recorder, launcher } = staleServiceHub('linux');

      await service.restart(LOCAL);
      await recorder.flush();

      expect(verbs(manager)).toEqual(['restartRetargeted']);
      expect(manager.retargeted).toEqual([launcher]);
      expect(manager.retargetHelpers).toEqual([]);
    });

    it('still restarts the unit as installed when the move fails', async () => {
      const { service, manager, recorder } = staleServiceHub('linux');
      manager.restartRetargetedFailWith = new Error('read-only unit directory');

      await service.restart(LOCAL);
      await recorder.flush();

      expect(verbs(manager)).toEqual(['restartRetargeted', 'restart']);
    });

    // launchd ends the hub's own job at the bootout, and the bootstrap that
    // follows would die with it: a job of its own, outside the hub's, has to
    // finish it.
    it('on launchd hands the move to a one-shot launchd helper outside the unit', async () => {
      const { service, manager, recorder, launcher } = staleServiceHub('darwin');

      await service.restart(LOCAL);
      await recorder.flush();

      expect(verbs(manager)).toEqual(['startRetargetHelper']);
      expect(manager.retargetHelpers).toEqual([
        {
          launcherPath: launcher,
          // In the hub's own log directory, next to service.log.
          logFile: join('/home/j/.mango/logs', 'service-retarget.log'),
        },
      ]);
    });

    it('on launchd falls back to restarting the unit in place when the helper cannot be loaded', async () => {
      const { service, manager, recorder } = staleServiceHub('darwin');
      manager.startRetargetHelperFailWith = new Error('launchctl bootstrap failed (exit 5)');

      await service.restart(LOCAL);
      await recorder.flush();

      expect(verbs(manager)).toEqual(['startRetargetHelper', 'restart']);
    });

    it('on launchd restarts in place when the unit is not stale', async () => {
      const { service, manager, recorder, launcher } = staleServiceHub('darwin');
      manager.setStatus({ execPath: launcher });

      await service.restart(LOCAL);
      await recorder.flush();

      expect(verbs(manager)).toEqual(['restart']);
      expect(manager.retargetHelpers).toEqual([]);
    });
  });

  it('refuses a remote browser with the guard, and a foreground hub with the command', async () => {
    const { service } = makeService();
    await expect(service.restart({ clientIp: '10.0.0.7' })).rejects.toBeInstanceOf(
      MachineActionBlockedError
    );
    const foreground = makeService({}, { ...DETACHED, logFile: '' });
    await expect(foreground.service.restart(LOCAL)).rejects.toMatchObject({
      name: 'MachineActionUnavailableError',
      reason: 'foreground',
      command: 'mangostudio restart',
    });
  });
});

describe('machineService.service', () => {
  it('installs the unit and hands over to it after responding', async () => {
    const { service, manager, recorder } = makeService();
    const response = await service.service('install', LOCAL);
    expect(response.accepted).toBe(true);
    expect(manager.calls).toEqual(['status', 'install']);
    expect(manager.installed[0]?.argv).toEqual([
      '/home/j/.mango/dist/current/mangostudio',
      'serve',
    ]);
    expect(manager.installed[0]?.env).not.toHaveProperty('API_PORT');
    expect(recorder.shutdowns).toBe(0);
    await recorder.flush();
    expect(recorder.shutdowns).toBe(1);
  });

  // A systemd unit still owns such a hub; a Windows task that is gone has left it behind.
  it.each([
    ['linux', 'service-installed', 0],
    ['win32', 'service-installed-handover', 1],
  ] as const)(
    'installs on %s over a service hub without a unit: %s',
    async (platform, outcome, shutdowns) => {
      const environment = { ...ENVIRONMENT, platform };
      const { service, recorder } = makeService({ environment: () => environment }, SERVICE);
      expect(await service.service('install', LOCAL)).toMatchObject({ outcome });
      expect(recorder.shutdowns).toBe(0);
      await recorder.flush();
      expect(recorder.shutdowns).toBe(shutdowns);
    }
  );

  it("installs the package manager's launcher, not the versioned path this hub runs from", async () => {
    const { service, manager } = makeService({
      executable: () => ({
        argv: ['/opt/homebrew/Cellar/mangostudio/0.1.1/libexec/mangostudio'],
        pointer: 'external',
      }),
      launcherPath: () => '/opt/homebrew/bin/mangostudio',
    });
    await service.service('install', LOCAL);
    expect(manager.installed[0]?.argv).toEqual(['/opt/homebrew/bin/mangostudio', 'serve']);
  });

  it('bakes the running bind target into the unit when it differs from config', async () => {
    const { service, manager } = makeService({}, { ...DETACHED, host: '0.0.0.0', port: 4000 });
    await service.service('install', LOCAL);
    expect(manager.installed[0]?.env).toMatchObject({ API_HOST: '0.0.0.0', API_PORT: '4000' });
  });

  it('refuses to install twice, and refuses without a persisted secret', async () => {
    const { service, manager } = makeService();
    manager.setStatus(installedAndRunning());
    await expect(service.service('install', LOCAL)).rejects.toMatchObject({
      reason: 'already-installed',
    });
    const unsaved = makeService({ secretPersisted: () => false });
    await expect(unsaved.service.service('install', LOCAL)).rejects.toBeInstanceOf(
      MachineActionUnavailableError
    );
  });

  it('turns a supervisor install refusal into a 409-shaped reason, not a raw throw', async () => {
    const { service, manager } = makeService();
    manager.installFailWith = new RuntimeServiceManagementError(
      'runtime_service_unsupported',
      'The Scheduled Task command for mangostudio.service is 9000 characters, over the 8192 Task Scheduler accepts.'
    );
    await expect(service.service('install', LOCAL)).rejects.toMatchObject({
      name: 'MachineActionUnavailableError',
      reason: 'install-failed',
      command: 'mangostudio service install',
    });
  });

  // The sibling of the install case above: the supervisor refuses each verb on
  // its own, and a raw RuntimeServiceManagementError past `mapMachineError` is
  // a 500 with the supervisor's English in it.
  it('turns a supervisor uninstall refusal into a 409-shaped reason, not a raw throw', async () => {
    const { service, manager } = makeService();
    manager.setStatus(installedAndRunning());
    manager.uninstallFailWith = new RuntimeServiceManagementError(
      'runtime_service_no_session_bus',
      'No D-Bus session bus for systemd user services.'
    );
    await expect(service.service('uninstall', LOCAL)).rejects.toMatchObject({
      name: 'MachineActionUnavailableError',
      reason: 'uninstall-failed',
      command: 'mangostudio service uninstall',
    });
  });

  it('removes the unit now for a detached hub, after responding for a service-managed one', async () => {
    const { service, manager, recorder } = makeService();
    manager.setStatus({ ...installedAndRunning(), running: false });
    const response = await service.service('uninstall', LOCAL);
    expect(response.outcome).toBe('service-removed');
    expect(manager.calls).toContain('uninstall');
    expect(recorder.scheduled).toHaveLength(0);

    const managed = makeService({}, SERVICE);
    managed.manager.setStatus(installedAndRunning());
    const deferred = await managed.service.service('uninstall', LOCAL);
    expect(deferred.outcome).toBe('service-removing');
    expect(managed.manager.calls).not.toContain('uninstall');
    await managed.recorder.flush();
    expect(managed.manager.calls).toContain('uninstall');
  });
});

describe('machineService.writeConfig', () => {
  const BODY = { environments: { installsEnabled: true as const } };

  function makeConfigService(fake: FakeConfigFile, overrides: Partial<MachineServiceDeps> = {}) {
    return createMachineService({
      configFilePath: () => '/home/j/.mango/config.toml',
      readConfigSource: fake.read,
      writeConfigFile: fake.write,
      reloadEffectiveInstallsEnabled: fake.reloadEffective,
      evaluateGuard: (clientIp) =>
        clientIp === '127.0.0.1'
          ? { allowed: true, reasons: [] }
          : { allowed: false, reasons: ['client-not-loopback'] },
      ...overrides,
    });
  }

  it('writes nothing while config.toml cannot be loaded', async () => {
    const fake = new FakeConfigFile('[security]\nallowSignUp = True\n');
    const service = makeConfigService(fake, {
      configProblem: () => 'Cannot parse config file /home/j/.mango/config.toml',
    });

    const refusal = await service.writeConfig(BODY, LOCAL).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(MachineActionUnavailableError);
    expect((refusal as MachineActionUnavailableError).reason).toBe('config-unreadable');
    expect(fake.writes).toEqual([]);
  });

  it('reads and writes through a symlinked config.toml, reporting the target', async () => {
    const fake = new FakeConfigFile();
    const service = makeConfigService(fake, {
      resolveConfigPath: (path) =>
        path === '/home/j/.mango/config.toml' ? '/home/j/dotfiles/mango.toml' : path,
    });

    const response = await service.writeConfig(BODY, LOCAL);

    expect(response.configFile).toBe('/home/j/dotfiles/mango.toml');
    expect(fake.writes.map((write) => write.path)).toEqual(['/home/j/dotfiles/mango.toml']);
  });

  it('creates the [environments] table when the file has none', async () => {
    const fake = new FakeConfigFile();
    const service = makeConfigService(fake);
    const response = await service.writeConfig(BODY, LOCAL);
    expect(Value.Check(MachineConfigWriteResponseSchema, response)).toBe(true);
    expect(response).toEqual({
      applied: true,
      configFile: '/home/j/.mango/config.toml',
      installsEnabled: true,
    });
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]?.path).toBe('/home/j/.mango/config.toml');
    expect(parseTomlDocument(fake.writes[0]?.contents ?? '')).toEqual({
      environments: { installs_enabled: true },
    });
  });

  it('changes one line of the file and keeps every other key and comment', async () => {
    const fake = new FakeConfigFile(
      '# my notes\n[server]\nport = 4000 # behind nginx\n\n[environments]\nlts_refresh = true\n# spare = 1\n'
    );
    const service = makeConfigService(fake);
    await service.writeConfig(BODY, LOCAL);
    expect(fake.writes[0]?.contents).toBe(
      '# my notes\n[server]\nport = 4000 # behind nginx\n\n[environments]\nlts_refresh = true\ninstalls_enabled = true\n# spare = 1\n'
    );
  });

  it('reports applied: false with reason env-override when .env still overrides it', async () => {
    const fake = new FakeConfigFile();
    fake.setEffective(false);
    const service = makeConfigService(fake);
    const response = await service.writeConfig(BODY, LOCAL);
    expect(response).toEqual({
      applied: false,
      configFile: '/home/j/.mango/config.toml',
      installsEnabled: false,
      reason: 'env-override',
    });
    // The write still happened: the file is meant to say `true` from now on
    // even though the environment override holds the effective value at false.
    expect(fake.writes).toHaveLength(1);
  });

  it('refuses a remote browser with the guard, before touching the file', async () => {
    const fake = new FakeConfigFile();
    const service = makeConfigService(fake);
    await expect(service.writeConfig(BODY, { clientIp: '10.0.0.7' })).rejects.toBeInstanceOf(
      MachineActionBlockedError
    );
    expect(fake.writes).toHaveLength(0);
  });
});

/** Stands in for the release checker: no network, an answer scripted per test. */
class FakeUpdateChecker {
  checkCalls = 0;

  constructor(private readonly cached: UpdateCheck | null) {}

  readCached = (): UpdateCheck | null => this.cached;

  check = (): Promise<UpdateCheck | null> => {
    this.checkCalls += 1;
    return Promise.resolve(this.cached);
  };
}

function installOriginProbe(overrides: Partial<InstallOriginProbe> = {}): InstallOriginProbe {
  return {
    platform: 'linux',
    env: {},
    execPath: '/home/j/.mango/dist/current/mangostudio',
    version: '0.1.1',
    standalone: true,
    container: false,
    home: '/home/j',
    readFile: () => null,
    ...overrides,
  };
}

describe('machineService.update', () => {
  it('reports a delegate plan and does not offer to upgrade for a bun-launched hub', async () => {
    const checker = new FakeUpdateChecker({
      channel: 'stable',
      currentVersion: '0.1.1',
      latestVersion: '0.1.1',
      updateAvailable: false,
      checkedAt: 6_000,
    });
    const { service } = makeService({
      installOriginProbe: () =>
        installOriginProbe({
          execPath: '/home/j/.bun/install/global/node_modules/mangostudio/bin/mangostudio',
        }),
      updatesConfig: () => ({ check: true, channel: null }),
      checker,
    });

    const status = await service.update(LOCAL);

    expect(Value.Check(MachineUpdateStatusSchema, status)).toBe(true);
    expect(status.installedVia.manager).toBe('bun');
    expect(status.canUpgrade).toBe(false);
    expect(status.reason).toBe('package-manager');
    expect(status.command).toBe('bun add -g mangostudio@latest');
    expect(checker.checkCalls).toBe(1);
  });

  it('reports an available update for a self-managed hub', async () => {
    const checker = new FakeUpdateChecker({
      channel: 'stable',
      currentVersion: '0.1.1',
      latestVersion: '0.2.0',
      updateAvailable: true,
      checkedAt: 6_000,
    });
    const { service } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      checker,
    });

    const status = await service.update(LOCAL);

    expect(status.installedVia.manager).toBe('self-managed');
    expect(status.canUpgrade).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.command).toBe('mangostudio upgrade');
    expect(status.check).toMatchObject({ latestVersion: '0.2.0', updateAvailable: true });
  });

  it('reports checks disabled without reading or refreshing the cache', async () => {
    const checker = new FakeUpdateChecker({
      channel: 'stable',
      currentVersion: '0.1.1',
      updateAvailable: false,
      checkedAt: 6_000,
    });
    const { service } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: false, channel: null }),
      checker,
    });

    const status = await service.update(LOCAL);

    expect(status.checksEnabled).toBe(false);
    expect(status.check).toBeNull();
    expect(checker.checkCalls).toBe(0);
  });

  it('reports the configured channel, not installedVia’s build-origin channel', async () => {
    // installOriginProbe() below reports a build whose own channel is
    // 'stable' (the default fixture); [updates] channel configures canary.
    // The two must not be conflated — a stable build configured for canary
    // shows canary here, the channel an upgrade would actually target.
    const checker = new FakeUpdateChecker({
      channel: 'canary',
      currentVersion: '0.1.1',
      latestVersion: '0.1.1-canary.deadbee',
      updateAvailable: true,
      checkedAt: 6_000,
    });
    const { service } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: 'canary' }),
      checker,
    });

    const status = await service.update(LOCAL);

    expect(status.installedVia.channel).toBe('stable');
    expect(status.channel).toBe('canary');
  });

  it('folds the local-surface guard into canUpgrade, so a remote reader sees the command block, not a button', async () => {
    const checker = new FakeUpdateChecker({
      channel: 'stable',
      currentVersion: '0.1.1',
      latestVersion: '0.2.0',
      updateAvailable: true,
      checkedAt: 6_000,
    });
    const { service } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      checker,
    });

    const remote = await service.update({ clientIp: '203.0.113.5' });
    expect(remote.canUpgrade).toBe(false);
    // Still the command a signed-in-but-remote reader can copy and run
    // themselves — this is a self-managed plan, unlike the delegate case
    // above, which already carries its own command for a different reason.
    expect(remote.command).toBe('mangostudio upgrade');

    const local = await service.update(LOCAL);
    expect(local.canUpgrade).toBe(true);
  });
});

/** Emits a fixed event list synchronously, then settles with a fixed report — enough to drive the SSE bridge. */
class FakeUpgradeService implements UpgradeService {
  readonly runCalls: UpgradeRunRequest[] = [];

  constructor(
    private readonly events: readonly UpgradeStreamEvent[],
    private readonly report: UpgradeReport
  ) {}

  run(
    request: UpgradeRunRequest,
    emit: (event: UpgradeStreamEvent) => void
  ): Promise<UpgradeReport> {
    this.runCalls.push(request);
    for (const event of this.events) emit(event);
    return Promise.resolve(this.report);
  }

  rollback(): Promise<UpgradeReport> {
    return Promise.resolve(this.report);
  }
}

const UPGRADED_SCHEDULED: UpgradeReport = {
  outcome: 'upgraded',
  installedVia: { manager: 'self-managed', channel: 'stable', executable: '/x' },
  currentVersion: '0.1.1',
  restart: 'scheduled',
  exitCode: 0,
};

describe('machineService.upgrade', () => {
  it('refuses a blocked caller before ever asking the engine anything', async () => {
    const upgradeService = new FakeUpgradeService([], UPGRADED_SCHEDULED);
    const { service } = makeService({ upgradeService });

    await expect(service.upgrade({}, { clientIp: '203.0.113.5' })).rejects.toThrow(
      MachineActionBlockedError
    );
    expect(upgradeService.runCalls).toEqual([]);
  });

  it('refuses a non-self plan with the reason and command, never streaming anything', async () => {
    const upgradeService = new FakeUpgradeService([], UPGRADED_SCHEDULED);
    const { service } = makeService({
      installOriginProbe: () =>
        installOriginProbe({
          execPath: '/home/j/.bun/install/global/node_modules/mangostudio/bin/mangostudio',
        }),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    let error: unknown;
    try {
      await service.upgrade({}, LOCAL);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(UpgradeUnavailableError);
    expect((error as UpgradeUnavailableError).reason).toBe('package-manager');
    expect((error as UpgradeUnavailableError).command).toBe('bun add -g mangostudio@latest');
    expect(upgradeService.runCalls).toEqual([]);
  });

  it('streams the engine’s events, ends with done, and schedules a scheduled restart afterward', async () => {
    const upgradeService = new FakeUpgradeService(
      [{ type: 'stage', stage: 'resolve', done: false }],
      UPGRADED_SCHEDULED
    );
    const { service, recorder } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    const source = await service.upgrade({ restart: true }, LOCAL);
    const events: UpgradeStreamEvent[] = [];
    for await (const event of source) events.push(event);

    expect(events).toEqual([
      { type: 'stage', stage: 'resolve', done: false },
      { type: 'done', done: true, ...UPGRADED_SCHEDULED },
    ]);
    expect(upgradeService.runCalls).toEqual([{ restart: true }]);

    expect(recorder.scheduled).toHaveLength(1);
    await recorder.flush();
    expect(recorder.spawned).toEqual([DETACHED]);
    expect(recorder.shutdowns).toBe(1);
  });

  it('restarts through the supervisor, not spawn+shutdown, when the hub is service-launched', async () => {
    const upgradeService = new FakeUpgradeService(
      [{ type: 'stage', stage: 'resolve', done: false }],
      UPGRADED_SCHEDULED
    );
    const { service, recorder, manager } = makeService(
      {
        installOriginProbe: () => installOriginProbe(),
        updatesConfig: () => ({ check: true, channel: null }),
        upgradeService,
      },
      SERVICE
    );

    const source = await service.upgrade({ restart: true }, LOCAL);
    for await (const _event of source) {
      // Drain to completion.
    }

    expect(recorder.scheduled).toHaveLength(1);
    await recorder.flush();
    expect(manager.calls).toEqual(['restart']);
    expect(recorder.spawned).toEqual([]);
    expect(recorder.shutdowns).toBe(0);
  });

  it('never schedules a restart when the report says not-running', async () => {
    const report: UpgradeReport = { ...UPGRADED_SCHEDULED, restart: 'not-running' };
    const upgradeService = new FakeUpgradeService([], report);
    const { service, recorder } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    const source = await service.upgrade({}, LOCAL);
    for await (const _event of source) {
      // Drain to completion.
    }

    expect(recorder.scheduled).toEqual([]);
  });

  it('still schedules a scheduled restart when the client disconnects before draining the done event', async () => {
    const upgradeService = new FakeUpgradeService(
      [{ type: 'stage', stage: 'resolve', done: false }],
      UPGRADED_SCHEDULED
    );
    const { service, recorder } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    const source = await service.upgrade({}, LOCAL);
    const iterator = source[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    expect(recorder.scheduled).toHaveLength(1);
  });

  it('schedules a scheduled restart after the engine settles, even when the client disconnected while it was still running', async () => {
    // Unlike the fixture above (whose fake settles synchronously), this one
    // holds `run()` open past the disconnect — reproducing a client leaving
    // mid-download, not just mid-stream-drain. `bridge.result()` is still
    // undefined when `finally` runs; only `bridge.settled` can catch this.
    let resolveRun: ((report: UpgradeReport) => void) | undefined;
    const upgradeService: UpgradeService = {
      run(_request, emit) {
        emit({ type: 'stage', stage: 'download', done: false });
        return new Promise<UpgradeReport>((resolve) => {
          resolveRun = resolve;
        });
      },
      rollback: () => Promise.resolve(UPGRADED_SCHEDULED),
    };
    const { service, recorder } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    const source = await service.upgrade({}, LOCAL);
    const iterator = source[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    // The disconnect happened before the engine had anything to report.
    expect(recorder.scheduled).toEqual([]);

    resolveRun?.(UPGRADED_SCHEDULED);
    // The restart is scheduled a few microtask hops after `run()` resolves
    // (bridge settlement, then `scheduleRestartIfNeeded`'s own `await
    // liveState()`) — a macrotask tick is a simpler wait than counting them.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recorder.scheduled).toHaveLength(1);
  });

  it('refuses a second concurrent upgrade with in-progress, then accepts a new one once the first stream ends', async () => {
    // `upgradeNow` sets the lock synchronously, before the returned async
    // generator is ever iterated — so the second call below is refused
    // without the fake engine needing to pause mid-run.
    const upgradeService = new FakeUpgradeService(
      [{ type: 'stage', stage: 'resolve', done: false }],
      UPGRADED_SCHEDULED
    );
    const { service } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    const first = await service.upgrade({}, LOCAL);
    // The generator body — and with it the engine's `run()` — only starts on
    // first pull; the lock itself was already set by `upgradeNow` above.
    const firstIterator = first[Symbol.asyncIterator]();
    await firstIterator.next();

    let error: unknown;
    try {
      await service.upgrade({}, LOCAL);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UpgradeUnavailableError);
    expect((error as UpgradeUnavailableError).reason).toBe('in-progress');
    expect((error as UpgradeUnavailableError).command).toBe('mangostudio status');
    // The lock, not a second call to the engine, is what refused it.
    expect(upgradeService.runCalls).toHaveLength(1);

    for (let step = await firstIterator.next(); !step.done; step = await firstIterator.next()) {
      // Drain the first stream to its `done` event, which frees the lock.
    }

    const second = await service.upgrade({}, LOCAL);
    for await (const _event of second) {
      // A third call is accepted once the first has fully ended.
    }
    expect(upgradeService.runCalls).toHaveLength(2);
  });

  it('frees the lock when the client disconnects before the stream reaches done', async () => {
    const upgradeService = new FakeUpgradeService(
      [{ type: 'stage', stage: 'resolve', done: false }],
      UPGRADED_SCHEDULED
    );
    const { service } = makeService({
      installOriginProbe: () => installOriginProbe(),
      updatesConfig: () => ({ check: true, channel: null }),
      upgradeService,
    });

    const first = await service.upgrade({}, LOCAL);
    const iterator = first[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    // A cancelled stream still runs the generator's `finally`, so the lock
    // is not held forever.
    const second = await service.upgrade({}, LOCAL);
    for await (const _event of second) {
      // Drain to completion.
    }
    expect(upgradeService.runCalls).toHaveLength(2);
  });
});
