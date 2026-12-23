/**
 * What the hub declares about the Antigravity CLI: no auth probe, and its library target. How the
 * runtime finds `agy` is tested in `agent_cli_definitions.rs`.
 */

import { describe, expect, it } from 'bun:test';

import { AGENT_CLI_DEFINITIONS } from '@mangostudio/shared/environments/detection';
import {
  assertLibraryRegistryConsistency,
  getLibraryTarget,
  listLibraryTargetLocationIds,
} from '@mangostudio/shared/library/host';

describe('AGENT_CLI_DEFINITIONS', () => {
  it('lists MangoStudio, then the external CLIs in order', () => {
    expect(AGENT_CLI_DEFINITIONS.map((definition) => definition.targetId)).toEqual([
      'mangostudio',
      'claude',
      'codex',
      'cursor',
      'antigravity',
    ]);
  });

  it('never probes Antigravity sign-in: the credentials live in the OS keyring', () => {
    expect(
      AGENT_CLI_DEFINITIONS.find((definition) => definition.targetId === 'antigravity')
    ).toEqual({ kind: 'cli', targetId: 'antigravity', auth: { kind: 'not-probed' } });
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
