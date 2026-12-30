import type { GitBranchInfo } from '@mangostudio/shared/git';

import { withoutKeys } from '../../../lib/without-keys';
import type { GitCommandResult, RunGitOptions } from '../infrastructure/git-cli';

/** Git bound to one repository. */
export type RepoGit = (
  args: readonly string[],
  options?: Pick<RunGitOptions, 'acceptedExitCodes'>
) => Promise<GitCommandResult>;

/** What Git resolves for a push of one branch; a field is empty where it resolves nothing. */
interface PushRefs {
  /**
   * `branch.<name>.pushRemote`, `remote.pushDefault` or `branch.<name>.remote`, in Git's order.
   * The name of a remote or, as `gh pr checkout` writes it for a fork, a URL.
   */
  readonly remote: string;
  /** Where a `remote.<name>.push` refspec sends the branch. */
  readonly refspecRef: string;
  /** Empty for a URL, and with `push.default=simple` when push and pull remotes differ. */
  readonly trackingRef: string;
  readonly upstream: string;
  readonly upstreamRemote: string;
}

async function readPushRefs(git: RepoGit, branch: string): Promise<PushRefs> {
  const fields = [
    'push:remotename',
    'push:remoteref',
    'push',
    'upstream',
    'upstream:remotename',
  ] as const;
  const format = fields.map((field) => `%(${field})`).join('%1f');
  const result = await git(['for-each-ref', `--format=${format}`, `refs/heads/${branch}`]);
  // `for-each-ref refs/heads/a` cannot also list `refs/heads/a/b`: Git allows only one of them.
  const [remote = '', refspecRef = '', trackingRef = '', upstream = '', upstreamRemote = ''] =
    result.stdout.trimEnd().split('\x1f');
  return { remote, refspecRef, trackingRef, upstream, upstreamRemote };
}

function trackingRefOn(remote: string, ref: string): string {
  return `refs/remotes/${remote}/${ref.replace(/^refs\/heads\//, '')}`;
}

/** True when the push goes somewhere the branch's upstream, or `origin` without one, does not say. */
function goesElsewhere(refs: PushRefs): boolean {
  // `.` is this repository: the branch tracks another local branch.
  if (!refs.remote || refs.remote === '.') return false;
  if (!refs.upstream) return refs.remote !== 'origin';
  if (refs.remote !== refs.upstreamRemote) return true;
  return refs.trackingRef !== '' && refs.trackingRef !== refs.upstream;
}

/** The `pushTarget` of a branch as the panel shows it; undefined for an ordinary push. */
export async function readPushTarget(
  git: RepoGit,
  branch: string
): Promise<GitBranchInfo['pushTarget']> {
  const refs = await readPushRefs(git, branch);
  if (!goesElsewhere(refs)) return undefined;
  const branchRef = `refs/heads/${branch}`;
  const target = refs.trackingRef || trackingRefOn(refs.remote, refs.refspecRef || branchRef);
  // 128: the clone has no such ref, because the branch was never pushed there or the target is a URL.
  const counted = await git(['rev-list', '--count', branchRef, `^${target}`, '--'], {
    acceptedExitCodes: [128],
  });
  return {
    remote: withoutKeys(refs.remote),
    unpushed: counted.exitCode === 0 ? Number(counted.stdout.trim()) : null,
  };
}

/** How the hub pushes one branch so that it lands where a plain `git push` would put it. */
export interface PushPlan {
  /** Arguments of `git push`, without the lease. */
  readonly args: readonly string[];
  /**
   * The same push without what the settings send along: the other branches of
   * `push.default=matching` or a push refspec, and the tags of `push.followTags`. Undefined
   * without a `ref`.
   */
  readonly branchOnlyArgs: readonly string[] | undefined;
  readonly remote: string;
  /** The remote as people may see it, when it is not the obvious one. */
  readonly pushedTo: string | undefined;
  /** False when the settings name no remote: nothing can have been pushed yet. */
  readonly configured: boolean;
  /** The ref on the remote; undefined when Git refuses to choose one. */
  readonly ref: string | undefined;
  /** The clone's record of `ref`; undefined when the remote is a URL. */
  readonly trackingRef: string | undefined;
}

/**
 * The `git config` entries whose key matches a POSIX expression, by key; the last value wins,
 * as in Git. Git lowercases the first and last part of a key and leaves the middle as it is.
 *
 * @example
 * (await readGitConfig(git, String.raw`^push\.default$`)).get('push.default'); // 'simple'
 */
export async function readGitConfig(
  git: RepoGit,
  keyPattern: string
): Promise<ReadonlyMap<string, string>> {
  const result = await git(['config', '-z', '--get-regexp', keyPattern], {
    acceptedExitCodes: [1],
  });
  const entries = result.stdout.split('\0').filter(Boolean);
  return new Map(
    entries.map((entry) => {
      const [key = '', ...value] = entry.split('\n');
      return [key, value.join('\n')];
    })
  );
}

/**
 * Follows Git's own settings to the remote, and leaves the tracking settings of a branch that has
 * them as they are: only a branch that tracks nothing gets an upstream from its first push.
 *
 * @param fallbackRemote - Chooses the remote when the settings name none.
 * @example
 * const plan = await planPush(repo.git, 'feat/x', () => defaultPushRemote(repo));
 * await repo.git(['push', ...plan.args]);
 */
export async function planPush(
  git: RepoGit,
  branch: string,
  fallbackRemote: () => Promise<string>
): Promise<PushPlan> {
  const refs = await readPushRefs(git, branch);
  const settings = await readGitConfig(
    git,
    String.raw`^(push\.default|branch\..*\.(remote|merge)|remote\..*\.url)$`
  );
  const remote = refs.remote || (await fallbackRemote());
  const branchRef = `refs/heads/${branch}`;
  const pullRemote = settings.get(`branch.${branch}.remote`);
  const merge = settings.get(`branch.${branch}.merge`);
  const setUpstream =
    merge === undefined && (pullRemote === undefined || pullRemote === remote)
      ? ['--set-upstream']
      : [];
  // A push that names the branch still goes through `remote.<name>.push`.
  const ref =
    refs.refspecRef ||
    (merge === undefined
      ? branchRef
      : trackedPushRef(settings.get('push.default'), branchRef, merge, pullRemote === remote));
  return {
    args: merge === undefined ? [...setUpstream, remote, branchRef] : [],
    branchOnlyArgs: ref
      ? ['--no-follow-tags', ...setUpstream, remote, `${branchRef}:${ref}`]
      : undefined,
    remote,
    pushedTo: goesElsewhere(refs) ? withoutKeys(remote) : undefined,
    configured: refs.remote !== '',
    ref,
    trackingRef:
      ref !== undefined && settings.has(`remote.${remote}.url`)
        ? refs.trackingRef || trackingRefOn(remote, ref)
        : undefined,
  };
}

/** `push.default` for a branch that tracks `merge`; undefined where Git refuses to push. */
function trackedPushRef(
  pushDefault: string | undefined,
  branchRef: string,
  merge: string,
  pushesToPullRemote: boolean
): string | undefined {
  switch (pushDefault) {
    case 'nothing':
      return undefined;
    case 'current':
    case 'matching':
      return branchRef;
    case 'upstream':
    case 'tracking':
      return pushesToPullRemote ? merge : undefined;
    default:
      return pushesToPullRemote && merge !== branchRef ? undefined : branchRef;
  }
}
