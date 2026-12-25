/**
 * Whether a pull request can come out of the checked-out branch at all.
 *
 * Asked before anything is pushed. `gh pr create` refuses a branch as its own base only once
 * the push has landed, and on the default branch that push is unreviewed work on `main`.
 */

import type { GithubRepo } from '@mangostudio/shared/github';

import { planPush, type RepoGit } from '../../git/application/git-push-target';
import { type GitRuntimeSelection, runGit } from '../../git/infrastructure/git-cli';

interface HeadTarget {
  readonly workdir: string;
  readonly selection: GitRuntimeSelection;
  readonly signal?: AbortSignal;
}

/** The checked-out branch as the head of a pull request to `repo`, into `base` or the default. */
export interface PullRequestHead {
  readonly branch: string;
  /**
   * True when the pull request would merge a branch into itself. `main` of a fork into `main`
   * of its parent is a different branch, and an ordinary pull request.
   */
  readonly isOwnBase: (repo: GithubRepo, base?: string) => boolean;
  /**
   * True when the base, as this clone last saw it, already has every commit of the branch. A
   * base that moved on since has them too, so GitHub would refuse the pull request.
   */
  readonly addsNoCommits: (repo: GithubRepo, base?: string) => Promise<boolean>;
}

export type ReadPullRequestHead = (target: HeadTarget) => Promise<PullRequestHead | undefined>;

/**
 * Reads the head of a pull request from the checkout; undefined on a detached HEAD.
 *
 * @example
 * const head = await readPullRequestHead({ workdir, selection });
 * if (head?.isOwnBase(repo)) refuse();
 */
export const readPullRequestHead: ReadPullRequestHead = async ({ workdir, selection, signal }) => {
  const git: RepoGit = (args, options) =>
    runGit(args, { ...options, cwd: workdir, signal, ...selection });

  const symbolic = await git(['symbolic-ref', '--quiet', 'HEAD'], { acceptedExitCodes: [1] });
  const branchRef = symbolic.stdout.trim();
  if (symbolic.exitCode !== 0 || !branchRef.startsWith('refs/heads/')) return undefined;
  const branch = shortName(branchRef);

  const settings = await readSettings(git);
  const remotes = readRemotes(settings);
  const { remote, ref: pushRef = branchRef } = await planPush(git, branch, () =>
    Promise.resolve((remotes.size === 1 && [...remotes.keys()][0]) || 'origin')
  );
  const baseOf = (repo: GithubRepo, base?: string) =>
    base ?? settings.get(`branch.${branch}.gh-merge-base`) ?? repo.defaultBranch;

  return {
    branch,
    isOwnBase: (repo, base) =>
      shortName(pushRef) === baseOf(repo, base) && pointsAt(remotes, remote, repo),
    addsNoCommits: async (repo, base) => {
      const baseRemote = [...remotes.keys()].find((name) => pointsAt(remotes, name, repo));
      if (baseRemote === undefined) return false;
      const baseRef = `refs/remotes/${baseRemote}/${baseOf(repo, base)}`;
      // 128: the clone has no record of the base, so `gh` has to answer.
      const added = await git(['rev-list', '--count', branchRef, `^${baseRef}`, '--'], {
        acceptedExitCodes: [128],
      });
      return added.exitCode === 0 && added.stdout.trim() === '0';
    },
  };
};

function shortName(ref: string): string {
  return ref.replace(/^refs\/heads\//, '');
}

/** The `git config` entries this module reads, by key; the last value wins, as in Git. */
async function readSettings(git: RepoGit): Promise<ReadonlyMap<string, string>> {
  const keys = String.raw`^(remote\..*\.(url|pushurl|gh-resolved)|branch\..*\.gh-merge-base)$`;
  const result = await git(['config', '-z', '--get-regexp', keys], { acceptedExitCodes: [1] });
  const entries = result.stdout.split('\0').filter(Boolean);
  return new Map(
    entries.map((entry) => {
      const [key = '', ...value] = entry.split('\n');
      return [key, value.join('\n')];
    })
  );
}

interface GitRemote {
  readonly url: string;
  /** `gh repo set-default` writes `base`, or the `owner/name` of a repository without a remote. */
  readonly ghResolved: string | undefined;
}

function readRemotes(settings: ReadonlyMap<string, string>): ReadonlyMap<string, GitRemote> {
  const remotes = new Map<string, GitRemote>();
  for (const [key, url] of settings) {
    const name = /^remote\.(.+)\.url$/.exec(key)?.[1];
    if (name === undefined) continue;
    remotes.set(name, {
      url: settings.get(`remote.${name}.pushurl`) ?? url,
      ghResolved: settings.get(`remote.${name}.gh-resolved`),
    });
  }
  return remotes;
}

/** `owner/name` out of `https://host/owner/name.git`, `git@host:owner/name` or a path. */
function repositoryName(url: string): string | undefined {
  const match = /([^/\\:]+)[/\\]([^/\\:]+?)(?:\.git)?[/\\]?$/.exec(url);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

function pointsAt(
  remotes: ReadonlyMap<string, GitRemote>,
  remote: string,
  repo: GithubRepo
): boolean {
  const known = remotes.get(remote);
  if (repositoryName(known?.url ?? remote) === repo.nameWithOwner.toLowerCase()) return true;
  // The URL of a renamed repository can still have the old name. With one remote, `gh` cannot
  // have answered about any other repository, unless it was told to.
  const ghPicksIt = known?.ghResolved === undefined || known.ghResolved === 'base';
  return known !== undefined && remotes.size === 1 && ghPicksIt;
}
