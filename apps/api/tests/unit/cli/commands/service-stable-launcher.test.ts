import { describe, expect, it } from 'bun:test';

import {
  createUserServiceManager,
  decodePowerShellArgv,
  execPathFromUnitBody,
  RestartRetargetedError,
  type UserServiceManager,
} from '@mangostudio/shared/machine/service';
import type { InstallManager } from '@mangostudio/shared/updates';

import { runRestart } from '../../../../src/cli/commands/restart';
import { runService, type ServiceDeps } from '../../../../src/cli/commands/service';
import type { ServerState } from '../../../../src/lib/server-state';
import {
  buildHubServiceDefinition,
  restartHubService,
} from '../../../../src/modules/machine/application/hub-service';
import { HUB_SERVICE_IDENTITY } from '../../../../src/modules/machine/domain/hub-service-identity';
import { restartLauncher } from '../../../../src/modules/updates/domain/install-origin';
import { FakeProcessController } from '../../../../tests/support/mocks/fake-process-controller';
import {
  FakeServiceManager,
  installedAndRunning,
} from '../../../support/mocks/fake-service-manager';
import { FakeUnitHost } from '../../../support/mocks/fake-unit-host';

/**
 * A package manager that puts the version in the path this process runs from:
 * the unit must record the launcher that follows its upgrades instead.
 */
interface ManagedLayout {
  readonly platform: 'linux' | 'darwin' | 'win32';
  readonly manager: InstallManager;
  readonly versioned: string;
  readonly launcher: string;
  /** The version a later upgrade moved the install to. */
  readonly upgradedVersioned: string;
}

const LAYOUTS: readonly ManagedLayout[] = [
  {
    platform: 'linux',
    manager: 'homebrew',
    versioned: '/home/linuxbrew/.linuxbrew/Cellar/mangostudio/0.1.1/libexec/mangostudio',
    launcher: '/home/linuxbrew/.linuxbrew/bin/mangostudio',
    upgradedVersioned: '/home/linuxbrew/.linuxbrew/Cellar/mangostudio/0.1.2/libexec/mangostudio',
  },
  {
    platform: 'darwin',
    manager: 'homebrew',
    versioned: '/opt/homebrew/Cellar/mangostudio/0.1.1/libexec/mangostudio',
    launcher: '/opt/homebrew/bin/mangostudio',
    upgradedVersioned: '/opt/homebrew/Cellar/mangostudio/0.1.2/libexec/mangostudio',
  },
  {
    platform: 'win32',
    manager: 'scoop',
    versioned: 'C:\\Users\\me\\scoop\\apps\\mangostudio\\0.1.1\\mangostudio.exe',
    launcher: 'C:\\Users\\me\\scoop\\apps\\mangostudio\\current\\mangostudio.exe',
    upgradedVersioned: 'C:\\Users\\me\\scoop\\apps\\mangostudio\\0.1.2\\mangostudio.exe',
  },
];

/** The launcher the manager left, as `restartLauncher` resolves it for a process running from `execPath`. */
function launcherFor(layout: ManagedLayout, execPath: string): string | undefined {
  return restartLauncher(
    { manager: layout.manager },
    { platform: layout.platform, execPath, pathExists: () => true }
  );
}

/** The unit as written: the file on systemd and launchd, the runner script inside the task on Windows. */
function unitText(host: FakeUnitHost): string {
  const body = host.unitBody();
  if (body !== null) return body;
  const encoded = /-EncodedCommand\s+(\S+)/.exec(host.taskArguments ?? '')?.[1];
  return decodePowerShellArgv(['-EncodedCommand', encoded ?? '']) ?? '';
}

/** What the unit currently starts, read back the way `service status` reads it. */
async function unitProgram(manager: UserServiceManager): Promise<string | undefined> {
  return (await manager.status()).execPath;
}

function installDeps(
  layout: ManagedLayout,
  manager: UserServiceManager,
  lines: string[]
): Partial<ServiceDeps> {
  return {
    manager,
    controller: new FakeProcessController(),
    readState: () => Promise.resolve(null),
    removeState: () => Promise.resolve(),
    log: (message) => lines.push(message),
    ensureAuthSecret: () => Promise.resolve(),
    secretPersisted: () => true,
    envFilePath: () => '/home/test/.mango/.env',
    configuredTarget: () => ({ host: '127.0.0.1', port: 3001 }),
    assertServeConfig: () => undefined,
    ensureDirs: () => Promise.resolve(),
    // What the process running the install resolves from its own path.
    executable: () => ({ argv: [layout.versioned], pointer: 'external' }),
    launcherPath: () => launcherFor(layout, layout.versioned),
    logFile: () => '/home/test/.mango/logs/service.log',
    platform: layout.platform,
    env: { PATH: '/usr/bin' },
  };
}

/** A unit as a release before this fix wrote it: the versioned path, whatever the manager. */
async function installStaleUnit(layout: ManagedLayout, manager: UserServiceManager): Promise<void> {
  await manager.install(
    buildHubServiceDefinition({
      executable: { argv: [layout.versioned], pointer: 'external' },
      unitName: 'mangostudio.service',
      logFile: '/home/test/.mango/logs/service.log',
      env: { PATH: '/usr/bin', DATABASE_PATH: '/srv/mango/db.sqlite', API_PORT: '4100' },
      platform: layout.platform,
    })
  );
}

describe('service install from a versioned path', () => {
  for (const layout of LAYOUTS) {
    const label = `${layout.platform} (${layout.manager})`;

    it(`${label}: writes the manager's launcher, not the version directory`, async () => {
      const host = new FakeUnitHost(layout.platform);
      const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
      const lines: string[] = [];

      await runService({ action: 'install', json: false }, installDeps(layout, manager, lines));

      expect(await unitProgram(manager)).toBe(layout.launcher);
      expect(unitText(host)).not.toContain(layout.versioned);
      expect(lines.join('\n')).toContain(`Runs:    ${layout.launcher} serve`);
    });
  }

  it('keeps naming the executable when the install has no launcher, as for npm', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const host = new FakeUnitHost('linux');
    const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());

    await runService(
      { action: 'install', json: false },
      { ...installDeps(layout, manager, []), launcherPath: () => undefined }
    );

    expect(await unitProgram(manager)).toBe(layout.versioned);
  });
});

describe('a unit written before the launcher was recorded', () => {
  for (const layout of LAYOUTS) {
    const label = `${layout.platform} (${layout.manager})`;

    it(`${label}: an upgrade moves it onto the launcher before the restart`, async () => {
      const host = new FakeUnitHost(layout.platform);
      const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
      await installStaleUnit(layout, manager);
      expect(await unitProgram(manager)).toBe(layout.versioned);
      host.commands.length = 0;

      await restartHubService(manager, layout.launcher, {
        probe: { platform: layout.platform, pathExists: () => true },
      });

      if (layout.platform === 'win32') {
        expect(host.retargetScripts).toHaveLength(1);
        // The task now reports the launcher, read back through the status script.
        expect(await unitProgram(manager)).toBe(layout.launcher);
        // Retarget first, then the restart script: the restart starts what was rewritten.
        expect(host.commands.findIndex((c) => c.includes('Set-ScheduledTask'))).toBeLessThan(
          host.commands.findIndex((c) => c.includes('Start-ScheduledTask'))
        );
      } else {
        expect(execPathFromUnitBody(host.unitBody() ?? '')).toBe(layout.launcher);
        // The supervisor rereads the rewritten file before the bounce.
        const reread = host.commands.findIndex((c) => /daemon-reload|bootout/.test(c));
        const bounce = host.commands.findIndex((c) => /restart|kickstart|bootstrap/.test(c));
        expect(reread).toBeGreaterThanOrEqual(0);
        expect(reread).toBeLessThan(bounce);
      }
    });
  }

  for (const layout of LAYOUTS.filter((entry) => entry.platform !== 'win32')) {
    it(`${layout.platform}: only the program changes in the rewritten unit`, async () => {
      const host = new FakeUnitHost(layout.platform);
      const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
      await installStaleUnit(layout, manager);
      const before = host.unitBody() ?? '';

      await restartHubService(manager, layout.launcher, {
        probe: { platform: layout.platform, pathExists: () => true },
      });

      expect(host.unitBody()).toBe(before.replace(layout.versioned, layout.launcher));
      expect(host.unitBody()).toContain('/srv/mango/db.sqlite');
      expect(host.unitBody()).toContain('4100');
    });
  }

  it('leaves a unit the operator pointed at another program alone', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const host = new FakeUnitHost('linux');
    const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
    await manager.install(
      buildHubServiceDefinition({
        executable: { argv: ['/srv/custom/mangostudio'], pointer: 'external' },
        unitName: 'mangostudio.service',
        logFile: '/home/test/.mango/logs/service.log',
        env: {},
        platform: 'linux',
      })
    );

    const moved = await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
    });

    expect(moved).toBeNull();
    expect(await unitProgram(manager)).toBe('/srv/custom/mangostudio');
    // Still bounced, as it was installed.
    expect(host.commands.some((command) => /restart/.test(command))).toBe(true);
  });

  it('leaves a unit that already runs the launcher alone', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const host = new FakeUnitHost('linux');
    const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
    await runService({ action: 'install', json: false }, installDeps(layout, manager, []));
    const before = host.unitBody();
    host.commands.length = 0;

    const moved = await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
    });

    expect(moved).toBeNull();
    expect(host.unitBody()).toBe(before);
    // Status reads are fine; nothing may reload or unload the unit.
    expect(host.commands.filter((command) => /daemon-reload|bootout/.test(command))).toEqual([]);
  });

  it('moves a unit whose version directory the manager already removed', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const host = new FakeUnitHost('linux');
    const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
    await installStaleUnit(layout, manager);

    // Only the launcher exists on disk; the Cellar entry the unit names is gone.
    const moved = await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: (path) => path === layout.launcher },
    });

    expect(moved).toEqual({ from: layout.versioned, to: layout.launcher });
  });

  it('restarts the unit as installed, and warns, when the retarget fails', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const manager = new FakeServiceManager({
      ...installedAndRunning(),
      execPath: layout.versioned,
    });
    manager.restartRetargetedFailWith = new Error('launchctl bootstrap failed (exit 5)');
    const warnings: string[] = [];

    const moved = await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
      warn: (message) => warnings.push(message),
    });

    expect(moved).toBeNull();
    expect(manager.calls).toEqual(['status', 'restartRetargeted', 'restart']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(layout.versioned);
    expect(warnings[0]).toContain('mangostudio service install');
    expect(warnings[0]).toContain('launchctl bootstrap failed (exit 5)');
  });

  it('restarts the unit as installed, and warns, when it cannot be read', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const manager = new FakeServiceManager({
      ...installedAndRunning(),
      installed: false,
      error: 'the scheduler does not answer',
    });
    const warnings: string[] = [];

    const moved = await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
      warn: (message) => warnings.push(message),
    });

    expect(moved).toBeNull();
    expect(manager.calls).toEqual(['status', 'restart']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('the scheduler does not answer');
    expect(warnings[0]).toContain('mangostudio service install');
  });

  it('says the unit could not be moved only for a failed rewrite, and then restarts it as installed', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const manager = new FakeServiceManager({
      ...installedAndRunning(),
      execPath: layout.versioned,
    });
    manager.restartRetargetedFailWith = new RestartRetargetedError({
      phase: 'rewrite',
      program: layout.launcher,
      unitMoved: false,
      cause: new Error('EACCES: permission denied'),
    });
    const warnings: string[] = [];

    await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
      warn: (message) => warnings.push(message),
    });

    expect(manager.calls).toEqual(['status', 'restartRetargeted', 'restart']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Could not move the service unit');
    // The reason once, not the phase wording wrapped around it a second time.
    expect(warnings[0]).toContain('(EACCES: permission denied)');
    expect(warnings[0]).not.toContain('Could not move the service unit onto');
  });

  it('surfaces a failed restart of an updated unit and does not restart it again', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const manager = new FakeServiceManager({
      ...installedAndRunning(),
      execPath: layout.versioned,
    });
    const restartFailure = new RestartRetargetedError({
      phase: 'restart',
      program: layout.launcher,
      unitMoved: true,
      cause: new Error('systemctl restart failed (exit 1): Unit is masked'),
    });
    manager.restartRetargetedFailWith = restartFailure;
    const warnings: string[] = [];

    const failure = await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
      warn: (message) => warnings.push(message),
    }).catch((error: unknown) => error);

    expect(failure).toBe(restartFailure);
    expect(manager.calls).toEqual(['status', 'restartRetargeted']);
    // Not the "could not move" advice: the unit was moved.
    expect(warnings).toEqual([]);
  });

  it('does not run a plain restart after a retarget that worked', async () => {
    const [layout] = LAYOUTS;
    if (!layout) throw new Error('no layouts');
    const manager = new FakeServiceManager({
      ...installedAndRunning(),
      execPath: layout.versioned,
    });
    const warnings: string[] = [];

    await restartHubService(manager, layout.launcher, {
      probe: { platform: 'linux', pathExists: () => true },
      warn: (message) => warnings.push(message),
    });

    expect(manager.calls).toEqual(['status', 'restartRetargeted']);
    expect(warnings).toEqual([]);
  });

  describe('on launchd, where the job only rereads its plist across a bootout and a bootstrap', () => {
    const DARWIN = LAYOUTS.find((entry) => entry.platform === 'darwin');
    const EIO = { exitCode: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };

    async function staleDarwinUnit(): Promise<{
      host: FakeUnitHost;
      manager: UserServiceManager;
      layout: ManagedLayout;
    }> {
      if (!DARWIN) throw new Error('no darwin layout');
      const host = new FakeUnitHost('darwin');
      const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
      await installStaleUnit(DARWIN, manager);
      host.commands.length = 0;
      return { host, manager, layout: DARWIN };
    }

    it('loads the rewritten plist only once the old job is gone', async () => {
      const { host, manager, layout } = await staleDarwinUnit();
      // The old job is still listed while it exits.
      host.lingerAfterBootout = 2;

      await restartHubService(manager, layout.launcher, {
        probe: { platform: 'darwin', pathExists: () => true },
      });

      expect(host.commands.map((command) => command.split(' ')[1])).toEqual([
        'print', // the status read that finds the stale unit
        'bootout',
        'print',
        'print',
        'print', // gone
        'bootstrap',
      ]);
      expect(host.sleeps).toHaveLength(2);
      expect(host.jobLoaded).toBe(true);
      expect(execPathFromUnitBody(host.unitBody() ?? '')).toBe(layout.launcher);
    });

    // The unit was rewritten and the job booted out when the bootstrap failed.
    // Restarting again as installed would run into the same refusal (or start
    // the new program through a second path), so the failure is the answer.
    it('surfaces a failed bootstrap as a failed restart of an updated unit, without a second restart', async () => {
      const { host, manager, layout } = await staleDarwinUnit();
      host.failLaunchctl('bootstrap', EIO, 1);
      const warnings: string[] = [];

      const failure = await restartHubService(manager, layout.launcher, {
        probe: { platform: 'darwin', pathExists: () => true },
        warn: (message) => warnings.push(message),
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(RestartRetargetedError);
      expect(failure).toMatchObject({ phase: 'restart', unitMoved: true });
      expect((failure as Error).message).toContain(`updated to run ${layout.launcher}`);
      expect((failure as Error).message).toContain(
        'launchctl bootstrap failed (exit 5): Bootstrap failed: 5: Input/output error'
      );
      // Neither a kickstart nor a second bootstrap.
      expect(host.commands.filter((command) => command.includes('kickstart'))).toEqual([]);
      expect(host.commands.filter((command) => command.includes('bootstrap'))).toHaveLength(1);
      expect(host.jobLoaded).toBe(false);
      // The plist is on the new program, so a later `service start` runs it.
      expect(execPathFromUnitBody(host.unitBody() ?? '')).toBe(layout.launcher);
      expect(warnings).toEqual([]);
    });

    it('a later start loads the job from the rewritten plist after that failed restart', async () => {
      const { host, manager, layout } = await staleDarwinUnit();
      host.failLaunchctl('bootstrap', EIO, 1);
      await restartHubService(manager, layout.launcher, {
        probe: { platform: 'darwin', pathExists: () => true },
      }).catch(() => undefined);
      expect(host.jobLoaded).toBe(false);

      await manager.start();

      expect(host.jobLoaded).toBe(true);
    });
  });
});

describe('mangostudio restart with a stale unit', () => {
  const HUB: ServerState = {
    pid: 42,
    port: 3001,
    host: '127.0.0.1',
    startedAt: 0,
    logFile: '/home/test/.mango/logs/service.log',
    version: '0.1.1',
    service: 'mangostudio.service',
  };

  for (const layout of LAYOUTS) {
    it(`${layout.platform} (${layout.manager}): starts a stopped unit on the launcher after the upgrade`, async () => {
      const host = new FakeUnitHost(layout.platform);
      const manager = createUserServiceManager(HUB_SERVICE_IDENTITY, host.deps());
      await installStaleUnit(layout, manager);
      const lines: string[] = [];
      let now = 0;
      // After the upgrade the CLI runs from the new version's directory.
      const launcher = launcherFor(layout, layout.upgradedVersioned);
      let started = false;

      await runRestart({
        manager,
        controller: new FakeProcessController([43]),
        readState: () => Promise.resolve(started ? { ...HUB, pid: 43 } : null),
        removeState: () => Promise.resolve(),
        confirmsHealthy: () => Promise.resolve(true),
        launcherPath: () => launcher,
        pathExists: () => true,
        platform: layout.platform,
        log: (message) => lines.push(message),
        now: () => now,
        sleep: (ms) => {
          now += ms;
          started = host.commands.some((c) => /start|bootstrap/i.test(c));
          return Promise.resolve();
        },
      });

      expect(lines.join('\n')).toContain(
        `Updated the service unit to run ${layout.launcher} (it named ${layout.versioned}).`
      );
      if (layout.platform === 'win32') {
        expect(host.retargetScripts).toHaveLength(1);
        expect(await unitProgram(manager)).toBe(layout.launcher);
      } else {
        expect(execPathFromUnitBody(host.unitBody() ?? '')).toBe(layout.launcher);
      }
    });
  }
});
