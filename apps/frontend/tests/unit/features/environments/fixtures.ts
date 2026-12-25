/**
 * Shared fixtures for the environments UI tests.
 */

import type {
  AgentCliStatus,
  InstallRecipePreview,
  RuntimeInstallation,
  RuntimeStatus,
  VersionManagerStatus,
} from '@mangostudio/shared/environments';
import type { MachineStatus } from '@mangostudio/shared/machine';

export function installation(
  overrides: Partial<RuntimeInstallation> & Pick<RuntimeInstallation, 'path' | 'version'>
): RuntimeInstallation {
  return {
    rawPath: overrides.path,
    origin: 'path',
    effective: false,
    ...overrides,
  };
}

export function runtimeStatus(overrides: Partial<RuntimeStatus> = {}): RuntimeStatus {
  return {
    id: 'node',
    health: 'ok',
    installations: [],
    findings: [],
    installable: true,
    probedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

export function versionManagerStatus(
  overrides: Partial<VersionManagerStatus> = {}
): VersionManagerStatus {
  return {
    id: 'nvm',
    installed: true,
    versions: [],
    findings: [],
    ...overrides,
  };
}

export function agentCliStatus(overrides: Partial<AgentCliStatus> = {}): AgentCliStatus {
  return {
    id: 'claude',
    targetId: 'claude',
    health: 'ok',
    installations: [],
    findings: [],
    installable: true,
    probedAtMs: 1_700_000_000_000,
    configHome: '/home/dev/.claude',
    configHomeExists: true,
    authenticated: false,
    authSignal: 'unknown',
    locations: [],
    ...overrides,
  };
}

/**
 * MangoStudio as the hub lists it among the agents on every machine: installed
 * and signed in, whatever else is there.
 *
 * @example
 * const nothingInstalled = [mangostudioStatus()];
 */
export function mangostudioStatus(): AgentCliStatus {
  return agentCliStatus({
    id: 'mangostudio',
    targetId: 'mangostudio',
    effective: installation({ path: '/usr/local/bin/mangostudio', version: '0.1.1' }),
    authenticated: true,
    authSignal: 'session',
  });
}

export function installRecipe(overrides: Partial<InstallRecipePreview> = {}): InstallRecipePreview {
  return {
    id: 'bun.install.official',
    runtimeId: 'bun',
    action: 'install',
    inputKind: 'none',
    platforms: ['linux', 'darwin'],
    argv: ['bash', '/tmp/installer.sh'],
    copyCommand: 'curl -fsSL https://bun.com/install | bash',
    requires: [],
    runnable: true,
    writes: ['$HOME/.bun'],
    networkAccess: true,
    timeoutMs: 300_000,
    supported: true,
    missingRequirements: [],
    guard: { allowed: true, reasons: [] },
    ...overrides,
  };
}

/** A hub running by hand: no service installed, every action available. */
export function machineStatus(overrides: Partial<MachineStatus> = {}): MachineStatus {
  return {
    hub: { running: true },
    service: {
      schemaVersion: 1,
      platform: 'linux',
      unitName: 'mangostudio.service',
      installed: false,
      enabled: false,
      running: false,
    },
    runtimeBinary: { path: null, present: false, version: null, versionMatches: null, error: null },
    hostSlot: { present: false, profile: 'full', directory: '/tmp', error: null },
    platform: 'linux',
    standalone: true,
    container: false,
    homeDir: '/home/dev',
    logsDir: '/home/dev/.mango/logs',
    configFile: null,
    actions: {
      guard: { allowed: true, reasons: [] },
      restart: { available: true, command: 'mangostudio restart' },
      installService: { available: true, command: 'mangostudio service install' },
      uninstallService: { available: false, command: 'mangostudio service uninstall' },
    },
    ...overrides,
  };
}
