import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Writes `<root>/<slug>/SKILL.md` with the given frontmatter and returns the skill directory. */
export function writeSkillFile(
  root: string,
  slug: string,
  frontmatter: string,
  body = 'Body.'
): string {
  const skillDir = join(root, slug);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}\n`, 'utf8');
  return skillDir;
}
