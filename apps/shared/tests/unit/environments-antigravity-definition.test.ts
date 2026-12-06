/**
 * The Antigravity CLI's detection definition: `agy`, a bare version, a Windows install
 * directory and no auth probe.
 *
 * The Rust twin (`agent_cli_definitions.rs`) is held to the same facts by its own tests; the
 * values below are the ones read live from `agy` 1.5.25 on 2026-12-06.
 */

import { describe, expect, it } from 'bun:test';

import {
  AGENT_CLI_DEFINITIONS,
  ANTIGRAVITY_AGENT_CLI_DEFINITION,
  antigravityWellKnownDirectories,
  parseAntigravityVersion,
} from '@mangostudio/shared/environments/detection';
import {
  assertLibraryRegistryConsistency,
  getLibraryTarget,
  listLibraryTargetLocationIds,
} from '@mangostudio/shared/library/host';

describe('parseAntigravityVersion', () => {
  it('reads the bare version `agy --version` prints', () => {
    expect(parseAntigravityVersion('1.5.25')).toEqual({ major: 1, minor: 5, patch: 25 });
    expect(parseAntigravityVersion('1.5.25\n')).toEqual({ major: 1, minor: 5, patch: 25 });
  });

  it('refuses text that is not a bare version, so another tool named agy is not taken for it', () => {
    for (const raw of ['agy 1.5.25', 'v1.5.25', '1.5', '1.5.25-beta', '', 'not a version']) {
      expect(parseAntigravityVersion(raw), `expected no version for ${JSON.stringify(raw)}`).toBe(
        null
      );
    }
  });
});

describe('antigravityWellKnownDirectories', () => {
  it('names %LOCALAPPDATA%\\agy\\bin on Windows only', () => {
    const windows = {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
    } as const;
    expect(antigravityWellKnownDirectories(windows)).toEqual([
      'C:\\Users\\tester\\AppData\\Local\\agy\\bin',
    ]);
    expect(antigravityWellKnownDirectories({ ...windows, platform: 'linux' })).toEqual([]);
    expect(antigravityWellKnownDirectories({ platform: 'win32', env: {} })).toEqual([]);
    expect(
      antigravityWellKnownDirectories({ platform: 'win32', env: { LOCALAPPDATA: ' ' } })
    ).toEqual([]);
  });
});

describe('ANTIGRAVITY_AGENT_CLI_DEFINITION', () => {
  it('searches `agy` only and keeps an unparsed version as an installation', () => {
    expect(ANTIGRAVITY_AGENT_CLI_DEFINITION.targetId).toBe('antigravity');
    expect(ANTIGRAVITY_AGENT_CLI_DEFINITION.runtime.id).toBe('antigravity');
    // The release archives name the binary `antigravity`; installs put `agy` on PATH.
    expect(ANTIGRAVITY_AGENT_CLI_DEFINITION.runtime.binaryNames).toEqual(['agy']);
    expect(ANTIGRAVITY_AGENT_CLI_DEFINITION.runtime.versionArgs).toEqual(['--version']);
    expect(ANTIGRAVITY_AGENT_CLI_DEFINITION.runtime.keepUnparsedVersion).toBe(true);
  });

  it('never probes sign-in: the credentials live in the OS keyring', () => {
    expect(ANTIGRAVITY_AGENT_CLI_DEFINITION.auth).toEqual({ kind: 'not-probed' });
  });

  it('is the last of the published agent CLI definitions', () => {
    expect(AGENT_CLI_DEFINITIONS.map((definition) => definition.targetId)).toEqual([
      'mangostudio',
      'claude',
      'codex',
      'cursor',
      'antigravity',
    ]);
  });
});

describe('the Antigravity library target', () => {
  it('is registered with its documented locations and no command directory', () => {
    const target = getLibraryTarget('antigravity');
    expect(target?.displayNameKey).toBe('library.targets.antigravity');
    expect(listLibraryTargetLocationIds('antigravity')).toEqual([
      'antigravity-skills',
      'antigravity-cli-skills',
      'antigravity-gemini-skills',
      'antigravity-agents',
      'antigravity-instructions',
      'antigravity-agents-md',
      'antigravity-rules',
      'antigravity-settings',
      'antigravity-hooks',
    ]);
    expect(target?.reads.command).toEqual([]);
  });

  it('keeps the registry consistent with the new target', () => {
    expect(() => assertLibraryRegistryConsistency()).not.toThrow();
  });

  it('keeps `~/.gemini` as its config home on every platform, whatever the environment sets', () => {
    const target = getLibraryTarget('antigravity');
    const env = { XDG_CONFIG_HOME: '/xdg', GEMINI_CLI_HOME: '/elsewhere' };
    expect(target?.resolveConfigHome({ platform: 'linux', homeDir: '/home/tester', env })).toBe(
      '/home/tester/.gemini'
    );
    expect(
      target?.resolveConfigHome({ platform: 'win32', homeDir: 'C:\\Users\\tester', env })
    ).toBe('C:\\Users\\tester\\.gemini');
  });
});
