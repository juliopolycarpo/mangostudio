/**
 * Whether a pull request can come out of the checked-out branch at all.
 *
 * Asked before anything is pushed. `gh pr create` refuses a branch as its own base only once
 * the push has landed, and on the default branch that push is unreviewed work on `main`.
 */

import type { GithubRepo, GithubWriteFailureReason } from '@mangostudio/shared/github';

import { planPush, readGitConfig, type RepoGit } from '../../git/application/git-push-target';
import { type GitRuntimeSelection, runGit } from '../../git/infrastructure/git-cli';
import { findBaseRemote, readRemotes, repositoryName } from './github-remotes';

interface HeadTarget {
  readonly workdir: string;
  readonly selection: GitRuntimeSelection;
  readonly signal?: AbortSignal;
}

/** The checked-out branch as the head of a pull request to `repo`, into `base` or the default. */
export interface PullRequestHead {
  readonly branch: string;
  /**
   * Why a push of this branch must not happen for a pull request. `head-is-base`: it would land
   * on the branch the pull request merges into. `base-unknown`: it goes to a branch of that name,
   * and the clone does not say in which repository. `main` of a fork into `main` of its parent is
   * a different branch, and an ordinary pull request.
   */
  readonly baseConflict: (
    repo: GithubRepo,
    base?: string
  ) => Extract<GithubWriteFailureReason, 'head-is-base' | 'base-unknown'> | undefined;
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
 * if (head?.baseConflict(repo)) refuse();
 */
export const readPullRequestHead: ReadPullRequestHead = async ({ workdir, selection, signal }) => {
  const git: RepoGit = (args, options) =>
    runGit(args, { ...options, cwd: workdir, signal, ...selection });

  const symbolic = await git(['symbolic-ref', '--quiet', 'HEAD'], { acceptedExitCodes: [1] });
  const branchRef = symbolic.stdout.trim();
  if (symbolic.exitCode !== 0 || !branchRef.startsWith('refs/heads/')) return undefined;
  const branch = shortName(branchRef);

  const remotes = await readRemotes(git);
  const mergeBases = await readGitConfig(git, String.raw`^branch\..*\.gh-merge-base$`);
  const { remote, ref: pushRef = branchRef } = await planPush(git, branch, () =>
    Promise.resolve((remotes.length === 1 && remotes[0]?.name) || 'origin')
  );
  const pushUrls = remotes.find(({ name }) => name === remote)?.pushUrls ?? [remote];
  const baseOf = (repo: GithubRepo, base?: string) =>
    base ?? mergeBases.get(`branch.${branch}.gh-merge-base`) ?? repo.defaultBranch;

  return {
    branch,
    baseConflict: (repo, base) => {
      if (shortName(pushRef) !== baseOf(repo, base)) return undefined;
      const baseRemote = findBaseRemote(remotes, repo);
      if (!baseRemote) return 'base-unknown';
      const pushesToBase = pushUrls.some((url) => {
        const name = repositoryName(url);
        return name !== undefined && baseRemote.repositoryNames.has(name);
      });
      return pushesToBase ? 'head-is-base' : undefined;
    },
    addsNoCommits: async (repo, base) => {
      const baseRemote = findBaseRemote(remotes, repo);
      if (!baseRemote) return false;
      const baseRef = `refs/remotes/${baseRemote.name}/${baseOf(repo, base)}`;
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
