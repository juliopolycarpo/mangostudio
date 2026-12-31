import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { useFixtureDirs } from '../../support/remove-fixture-dir';
import { writeSkillFile } from '../../support/skill-files';

const makeFixtureDir = useFixtureDirs('skill-files');

describe('writeSkillFile', () => {
  it('writes SKILL.md under the skill slug', () => {
    const skillDir = writeSkillFile(makeFixtureDir(), 'notes', 'name: notes');

    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe(
      '---\nname: notes\n---\n\nBody.\n'
    );
  });
});
