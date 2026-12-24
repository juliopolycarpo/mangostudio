import type { StashEntry } from '@mangostudio/shared/git';

/** What `parseStashList` reads: the stash commit, its selector and its reflog subject. */
export const STASH_LIST_FORMAT = '--format=%H%x00%gd%x00%gs';

const STASH_SELECTOR_PATTERN = /^stash@\{(\d+)}$/;
const STASH_SUBJECT_PATTERN = /^(?:On|WIP on) ([^:]+): (.*)$/;

/** Parses `git stash list` printed with {@link STASH_LIST_FORMAT}, without depending on locale. */
export function parseStashList(output: string): StashEntry[] {
  const stashes: StashEntry[] = [];

  for (const record of output.split('\n')) {
    const [hash = '', selector = '', ...subjectParts] = record.split('\0');
    const indexMatch = STASH_SELECTOR_PATTERN.exec(selector);
    if (!indexMatch) continue;

    const entry = { hash, index: Number(indexMatch[1]) };
    const subject = subjectParts.join('\0');
    const subjectMatch = STASH_SUBJECT_PATTERN.exec(subject);
    stashes.push(
      subjectMatch
        ? { ...entry, branch: subjectMatch[1], message: subjectMatch[2] }
        : { ...entry, message: subject }
    );
  }

  return stashes;
}
