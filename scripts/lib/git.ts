// Git helpers for change-scoped runs (--staged / --changed) and workspace mapping.

import type { WorkspaceName } from './config';

/**
 * Run a git command via Bun's native spawnSync and return stdout.
 * Args are passed as a list (no shell), so refs never need escaping.
 * Throws with stderr on a non-zero exit.
 * // Usage: const sha = git(['rev-parse', 'HEAD']).trim();
 */
function git(args: string[], cwd?: string): string {
  const result = Bun.spawnSync(['git', ...args], cwd ? { cwd } : {});
  if (!result.success) {
    throw new Error(result.stderr.toString().trim() || `git ${args.join(' ')} failed`);
  }
  return result.stdout.toString();
}

/** Run a git command that prints NUL-terminated paths (`-z`). Without `-z` git quotes non-ASCII names. */
function gitPaths(args: string[], cwd?: string): string[] {
  return git(args, cwd).split('\0').filter(Boolean);
}

/**
 * `git diff` arguments that list every changed path. `--no-renames` reports a
 * rename as its deletion and its addition: with rename detection only the
 * destination is listed, and the workspace that lost the file is not checked.
 */
const DIFF_PATHS = ['diff', '--no-renames', '--name-only', '-z'];

/**
 * Files staged for commit, deletions included.
 *
 * A deletion is a change like any other to everything downstream: these paths
 * only ever select workspaces and gates by pattern, and removing a file is
 * exactly as able to break its importers, or to leave a generated artifact
 * missing, as editing one. Excluding `D` made a commit whose only staged change
 * was a deletion exit as "nothing to check" — `getChangedFiles` never filtered,
 * so the same commit failed on somebody else's run instead.
 *
 * @example
 * getStagedFiles(); // ['apps/api/src/routes/chats.ts']
 */
export function getStagedFiles(cwd?: string): string[] {
  return gitPaths([...DIFF_PATHS, '--cached', '--diff-filter=ACMD'], cwd);
}

/** Files changed between baseRef and HEAD. */
export function getChangedFiles(baseRef: string, cwd?: string): string[] {
  return gitPaths([...DIFF_PATHS, `${baseRef}...HEAD`], cwd);
}

/**
 * Files that differ between `baseRef` and the working tree: committed, staged,
 * unstaged and untracked alike, as repository-relative paths. This is the set
 * `bun test --changed=<baseRef>` selects from, so a caller planning around that
 * flag sees the same files Bun will.
 *
 * @example
 * getWorkingTreeChanges('origin/main'); // ['apps/api/src/app.ts', 'notes.md']
 */
export function getWorkingTreeChanges(baseRef: string, cwd?: string): string[] {
  const tracked = gitPaths([...DIFF_PATHS, baseRef], cwd);
  const untracked = gitPaths(
    ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', ':/'],
    cwd
  );
  return [...new Set([...tracked, ...untracked])];
}

/**
 * Every file in the checkout that Git does not ignore: tracked files plus new
 * unignored ones, as repository-relative paths. A tracked file deleted from the
 * working tree is still listed.
 *
 * @example
 * listCheckoutFiles(); // ['AGENTS.md', 'apps/api/src/app.ts', ...]
 */
export function listCheckoutFiles(cwd?: string): string[] {
  return [
    ...new Set(gitPaths(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], cwd)),
  ];
}

/**
 * The merge-base of HEAD and `ref`, as a full sha. `bun test --changed=<ref>`
 * diffs against `ref` itself, so a base branch that moved on would pull its own
 * new commits into the selection; passing the merge-base keeps it to this
 * branch's changes, the same range `getChangedFiles` reads.
 *
 * @example
 * resolveMergeBase('origin/main'); // '7d7263d6…'
 */
export function resolveMergeBase(ref: string, cwd?: string): string {
  return git(['merge-base', 'HEAD', ref], cwd).trim();
}

/** Reduce a file list to the affected workspaces and whether root files changed. */
export function mapFilesToWorkspaces(files: string[]): {
  workspaces: WorkspaceName[];
  includeRoot: boolean;
} {
  const set = new Set<WorkspaceName>();
  let includeRoot = false;
  for (const f of files) {
    if (f.startsWith('apps/frontend/')) set.add('frontend');
    else if (f.startsWith('apps/api/')) set.add('api');
    else if (f.startsWith('apps/shared/')) set.add('shared');
    else includeRoot = true;
  }
  return { workspaces: [...set], includeRoot };
}

/** Merge-base with origin/main, falling back to HEAD~1 outside a tracked branch. */
export function resolveDefaultBase(cwd?: string): string {
  try {
    return git(['merge-base', 'HEAD', 'origin/main'], cwd).trim();
  } catch {
    return 'HEAD~1';
  }
}

/** The files a `--staged` or `--changed` run is scoped to. */
export interface ScopedFiles {
  readonly files: string[];
  /** Names the selection in messages: "No staged files". */
  readonly label: 'staged' | 'changed';
}

/**
 * The files a run is scoped to by its flags, or null when it is not scoped.
 * `--staged` wins over `--changed`, whose base is `--base` or the default one.
 *
 * @example
 * selectScopedFiles({ '--staged': true }, {}); // { files: ['apps/api/src/app.ts'], label: 'staged' }
 */
export function selectScopedFiles(
  flags: Readonly<Record<string, boolean>>,
  values: Readonly<Record<string, string>>,
  cwd?: string
): ScopedFiles | null {
  if (flags['--staged']) return { files: getStagedFiles(cwd), label: 'staged' };
  if (flags['--changed']) {
    const base = values['--base'] ?? resolveDefaultBase(cwd);
    return { files: getChangedFiles(base, cwd), label: 'changed' };
  }
  return null;
}
