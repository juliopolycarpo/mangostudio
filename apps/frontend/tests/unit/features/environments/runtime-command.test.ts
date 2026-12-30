import { describe, expect, it } from 'bun:test';

import { DEFAULT_SSH_RUNTIME_PATH } from '@mangostudio/shared/environments/values';

import {
  installedRuntimeCommand,
  runtimeShellCommands,
} from '../../../../src/features/environments/runtime-command';

describe('installedRuntimeCommand', () => {
  it.each([
    [DEFAULT_SSH_RUNTIME_PATH, '~/.mango/runtime/remote/current/mangostudio-runtime setup'],
    ['/home/ana/mangostudio-runtime', '/home/ana/mangostudio-runtime setup'],
    ['/home/Ana Lima/rt', "'/home/Ana Lima/rt' setup"],
    // Quoted, `~` would name a folder called `~`.
    ['~/my tools/rt', "~/'my tools/rt' setup"],
    ['C:\\Users\\ana\\rt.exe', 'C:\\Users\\ana\\rt.exe setup'],
    // PowerShell prints a quoted path instead of running it unless `&` calls it.
    ['C:\\Users\\Ana Lima\\rt.exe', "& 'C:\\Users\\Ana Lima\\rt.exe' setup"],
    ["C:\\Users\\O'Neil\\rt.exe", "& 'C:\\Users\\O''Neil\\rt.exe' setup"],
    ['C:\\Users\\D’Angelo\\rt.exe', "& 'C:\\Users\\D’’Angelo\\rt.exe' setup"],
  ])('calls %s as %s', (path, command) => {
    expect(installedRuntimeCommand(path, 'setup')).toBe(command);
  });
});

describe('runtimeShellCommands', () => {
  it('prints for both shells while the hub has not said what the machine runs', () => {
    expect(runtimeShellCommands(undefined)).toEqual([
      { shell: 'posix', runtime: './mangostudio-runtime', serviceInstall: undefined },
      { shell: 'windows', runtime: '.\\mangostudio-runtime.exe', serviceInstall: undefined },
    ]);
  });

  it('leaves out the shell a machine that reported its platform does not have', () => {
    const shells = runtimeShellCommands([
      {
        platformId: 'darwin-arm64',
        download: 'curl …',
        install: './mangostudio-runtime install',
        setup: './mangostudio-runtime setup',
        serviceInstall: './mangostudio-runtime service install --mode connect',
      },
    ]);
    expect(shells).toEqual([
      {
        shell: 'posix',
        runtime: './mangostudio-runtime',
        serviceInstall: './mangostudio-runtime service install --mode connect',
      },
    ]);
  });
});
