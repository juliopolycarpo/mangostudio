import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  collectSkillsDiagnostics,
  type SkillDiagnosticsSource,
} from '../../../../src/modules/skills/application/skill-diagnostics';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

let root: string;
let mangoDir: string;
let agentsDir: string;
let claudeDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'skill-diag-'));
  mangoDir = join(root, 'mango');
  agentsDir = join(root, 'agents');
  claudeDir = join(root, 'claude');
});

// The three source directories live inside `root`; removing only them left
// `root` itself behind on every test.
afterEach(() => {
  removeFixtureDirSync({ role: 'skill-diagnostics', path: root });
});

function writeSkill(dir: string, slug: string, frontmatter: string): void {
  const skillDir = join(dir, slug);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\n${frontmatter}\n---\n\nBody.\n`, 'utf8');
}

function sources(
  overrides: Partial<Record<'agents' | 'claude', boolean>> = {}
): SkillDiagnosticsSource[] {
  return [
    { source: 'mango', dir: mangoDir, enabled: true },
    { source: 'agents', dir: agentsDir, enabled: overrides.agents ?? false },
    { source: 'claude', dir: claudeDir, enabled: overrides.claude ?? false },
  ];
}

function run(input: { sources: SkillDiagnosticsSource[]; disabledKeys?: ReadonlySet<string> }) {
  return collectSkillsDiagnostics({
    config: { dir: mangoDir, origin: 'default' },
    sources: input.sources,
    disabledKeys: input.disabledKeys ?? new Set(),
  });
}

describe('collectSkillsDiagnostics', () => {
  it('reports source health and counts a valid skill as active', () => {
    writeSkill(mangoDir, 'alpha', 'name: alpha\ndescription: Alpha skill');

    const diag = run({ sources: sources() });

    const mango = diag.sources.find((source) => source.source === 'mango');
    expect(mango).toMatchObject({ health: 'ok', skillCount: 1, enabled: true });
    // agents/claude dirs were never created → missing.
    expect(diag.sources.find((source) => source.source === 'agents')?.health).toBe('missing');
    expect(diag.skills.find((skill) => skill.key === 'mango:alpha')?.state).toBe('active');
  });

  it('flags a frontmatter typo as invalid with the reason', () => {
    writeSkill(mangoDir, 'broken', 'name: wrong-name\ndescription: Mismatched name');

    const diag = run({ sources: sources() });

    const broken = diag.skills.find((skill) => skill.key === 'mango:broken');
    expect(broken?.state).toBe('invalid');
    expect(broken?.error).toContain('name');
  });

  it('marks a lower-precedence copy as shadowed by the winning source', () => {
    writeSkill(mangoDir, 'shared', 'name: shared\ndescription: Mango copy');
    writeSkill(agentsDir, 'shared', 'name: shared\ndescription: Agents copy');

    const diag = run({ sources: sources({ agents: true }) });

    expect(diag.skills.find((skill) => skill.key === 'mango:shared')?.state).toBe('active');
    const shadowed = diag.skills.find((skill) => skill.key === 'agents:shared');
    expect(shadowed?.state).toBe('shadowed');
    expect(shadowed?.shadowedBy).toBe('mango');
  });

  it('reports a disabled skill as disabled', () => {
    writeSkill(mangoDir, 'muted', 'name: muted\ndescription: Turned off');

    const diag = run({ sources: sources(), disabledKeys: new Set(['mango:muted']) });

    expect(diag.skills.find((skill) => skill.key === 'mango:muted')?.state).toBe('disabled');
  });

  it('counts a disabled source but keeps its skills out of the in-play list', () => {
    writeSkill(claudeDir, 'gamma', 'name: gamma\ndescription: Claude skill');

    const diag = run({ sources: sources({ claude: false }) });

    const claude = diag.sources.find((source) => source.source === 'claude');
    expect(claude).toMatchObject({ health: 'ok', skillCount: 1, enabled: false });
    // Source is off, so the skill never appears in the resolved list.
    expect(diag.skills.some((skill) => skill.key === 'claude:gamma')).toBe(false);
  });

  it('lists skill folders reached through a link, inside or outside the source', () => {
    for (const [slug, parent] of [
      ['stored', join(mangoDir, '.store')],
      ['elsewhere', join(root, 'elsewhere')],
    ]) {
      writeSkill(parent, slug, `name: ${slug}\ndescription: Linked skill`);
      // A junction needs no privilege on Windows; other platforms ignore the type.
      symlinkSync(join(parent, slug), join(mangoDir, slug), 'junction');
    }

    const diag = run({ sources: sources() });

    expect(diag.skills.filter((skill) => !skill.key.startsWith('mango:.'))).toEqual([
      { key: 'mango:elsewhere', source: 'mango', state: 'active' },
      { key: 'mango:stored', source: 'mango', state: 'active' },
    ]);
  });

  it('skips links the skill list skips: to nothing or with a dot name', () => {
    writeSkill(join(root, 'elsewhere'), 'hidden', 'name: hidden\ndescription: Hidden');
    mkdirSync(mangoDir);
    symlinkSync(join(root, 'elsewhere', 'hidden'), join(mangoDir, '.hidden'), 'junction');
    symlinkSync(join(root, 'gone'), join(mangoDir, 'dangling'), 'junction');

    expect(run({ sources: sources() }).skills).toEqual([]);
  });

  // A file link needs a privilege Windows does not give by default.
  it.skipIf(process.platform === 'win32')('skips a link to a file', () => {
    mkdirSync(mangoDir);
    writeFileSync(join(root, 'notes'), 'x', 'utf8');
    symlinkSync(join(root, 'notes'), join(mangoDir, 'notes'), 'file');

    expect(run({ sources: sources() }).skills).toEqual([]);
  });

  it('marks an unreadable directory as unreadable', () => {
    // A file where a skills directory is expected is a read failure, not ENOENT.
    writeFileSync(mangoDir, 'not a directory', 'utf8');

    const diag = run({ sources: sources() });

    expect(diag.sources.find((source) => source.source === 'mango')?.health).toBe('unreadable');
  });
});
