import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  collectSkillsDoctorChecks,
  type SkillsDoctorInput,
} from '../../../src/cli/skills-doctor-checks';
import { findCheckRow } from '../../support/doctor-check-row';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';
import { writeSkillFile } from '../../support/skill-files';

let root: string;
let mangoDir: string;
let agentsDir: string;
let claudeDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'skills-doctor-'));
  mangoDir = join(root, 'mango');
  agentsDir = join(root, 'agents');
  claudeDir = join(root, 'claude');
});

// The three source directories live inside `root`; removing only them left
// `root` itself behind on every test.
afterEach(() => {
  removeFixtureDirSync({ role: 'skills-doctor-checks', path: root });
});

function run(overrides: Partial<SkillsDoctorInput> = {}) {
  return collectSkillsDoctorChecks({
    configDir: mangoDir,
    configOrigin: 'default',
    sourceToggles: { agents: false, claude: false },
    disabledKeys: new Set(),
    thirdPartyDirs: { agents: agentsDir, claude: claudeDir },
    ...overrides,
  });
}

describe('collectSkillsDoctorChecks', () => {
  it('renders the config origin and per-source rows', () => {
    writeSkillFile(mangoDir, 'alpha', 'name: alpha\ndescription: Alpha');

    const results = run({ configOrigin: 'env' });

    expect(findCheckRow(results, 'Skills config').detail).toContain('(from env)');
    expect(findCheckRow(results, 'Skills mango').detail).toContain('— 1 skill');
    // A healthy active skill gets no dedicated row.
    expect(results.some((row) => row.label === 'Skill mango:alpha')).toBe(false);
  });

  it('fails an invalid skill and warns a shadowed one', () => {
    writeSkillFile(mangoDir, 'broken', 'name: nope\ndescription: bad');
    writeSkillFile(mangoDir, 'shared', 'name: shared\ndescription: mango');
    writeSkillFile(agentsDir, 'shared', 'name: shared\ndescription: agents');

    const results = run({ sourceToggles: { agents: true, claude: false } });

    expect(findCheckRow(results, 'Skill mango:broken').status).toBe('fail');
    const shadowed = findCheckRow(results, 'Skill agents:shared');
    expect(shadowed.status).toBe('warn');
    expect(shadowed.detail).toContain('shadowed by mango');
  });

  it('marks a disabled skill and notes a disabled source', () => {
    writeSkillFile(mangoDir, 'muted', 'name: muted\ndescription: off');
    writeSkillFile(claudeDir, 'gamma', 'name: gamma\ndescription: claude');

    const results = run({ disabledKeys: new Set(['mango:muted']) });

    expect(findCheckRow(results, 'Skill mango:muted').detail).toContain('disabled in settings');
    expect(findCheckRow(results, 'Skills claude').detail).toContain('(source disabled)');
  });

  it.skipIf(process.platform === 'win32')(
    'reports a usable-looking copy withheld by a failed higher-priority scan',
    () => {
      symlinkSync(join(mangoDir, 'missing'), agentsDir, 'dir');
      writeSkillFile(claudeDir, 'fallback', 'name: fallback\ndescription: Claude copy');
      writeSkillFile(claudeDir, 'invalid-copy', 'name: wrong-name\ndescription: Invalid copy');

      const results = run({ sourceToggles: { agents: true, claude: true } });
      expect(results.find((row) => row.label === 'Skill claude:fallback')?.detail ?? null).toBe(
        'higher-priority skill location could not be scanned'
      );
      expect(findCheckRow(results, 'Skill claude:invalid-copy').detail).toBe(
        'higher-priority skill location could not be scanned'
      );
    }
  );

  it.skipIf(process.platform === 'win32')(
    'reports a withheld skill when the higher source has a dangling parent',
    () => {
      symlinkSync(join(mangoDir, 'missing'), agentsDir, 'dir');
      writeSkillFile(claudeDir, 'fallback', 'name: fallback\ndescription: Claude copy');

      const results = run({
        sourceToggles: { agents: true, claude: true },
        thirdPartyDirs: { agents: join(agentsDir, 'nested', 'skills'), claude: claudeDir },
      });
      expect(results.find((row) => row.label === 'Skill claude:fallback')?.detail ?? null).toBe(
        'higher-priority skill location could not be scanned'
      );
    }
  );

  it('keeps fallback available when the higher source is blocked by a file', () => {
    writeFileSync(agentsDir, 'not a directory');
    writeSkillFile(claudeDir, 'fallback', 'name: fallback\ndescription: Claude copy');

    const results = run({
      sourceToggles: { agents: true, claude: true },
      thirdPartyDirs: { agents: join(agentsDir, 'skills'), claude: claudeDir },
    });
    expect(findCheckRow(results, 'Skills agents').status).toBe('fail');
    expect(results.some((row) => row.label === 'Skill claude:fallback')).toBe(false);
  });

  it('keeps fallback available when an ENOENT probe then finds a file parent', () => {
    writeFileSync(agentsDir, 'not a directory');
    writeSkillFile(claudeDir, 'fallback', 'name: fallback\ndescription: Claude copy');
    const higherSource = join(agentsDir, 'skills');
    const readBeforeParentReplacement = new Proxy(fs.readdirSync, {
      apply(read, receiver, args) {
        if (args[0] === higherSource) {
          throw Object.assign(new Error('missing before the parent was replaced'), {
            code: 'ENOENT',
          });
        }
        return Reflect.apply(read, receiver, args);
      },
    });
    const listing = spyOn(fs, 'readdirSync').mockImplementation(readBeforeParentReplacement);
    try {
      const results = run({
        sourceToggles: { agents: true, claude: true },
        thirdPartyDirs: { agents: higherSource, claude: claudeDir },
      });
      expect(findCheckRow(results, 'Skills agents').status).toBe('fail');
      expect(
        results.find((row) => row.label === 'Skill claude:fallback')?.detail ?? null
      ).toBeNull();
    } finally {
      listing.mockRestore();
    }
  });

  it('fails an unreadable enabled source', () => {
    writeFileSync(mangoDir, 'not a dir', 'utf8');

    const results = run();

    expect(findCheckRow(results, 'Skills mango').status).toBe('fail');
  });
});
