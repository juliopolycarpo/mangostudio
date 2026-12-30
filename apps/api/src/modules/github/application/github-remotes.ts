/**
 * Which remote of a clone is the repository `gh` answers about.
 *
 * The order and the filters are those of `gh` without a terminal: `TranslateRemotes` and
 * `ResolvedRemotes.BaseRepo` in the `context` package of cli/cli, and `remoteResolver` in
 * `pkg/cmd/factory`.
 */

import type { GithubRepo } from '@mangostudio/shared/github';

import { readGitConfig, type RepoGit } from '../../git/application/git-push-target';

export interface GitRemote {
  readonly name: string;
  readonly fetchUrl: string | undefined;
  /** Every URL a push goes to; the fetch URL where no other is set. */
  readonly pushUrls: readonly string[];
  /**
   * `gh repo set-default` writes `base`, or the `owner/name` of a repository when no remote has
   * that name: a parent without a remote, or a renamed repository.
   */
  readonly ghResolved: string | undefined;
}

/** Remotes by name, with their URLs as `insteadOf` rewrites them, which is how `gh` reads them. */
export async function readRemotes(git: RepoGit): Promise<readonly GitRemote[]> {
  const listed = await git(['remote', '-v']);
  const resolved = await readGitConfig(git, String.raw`^remote\..*\.gh-resolved$`);
  const urls = new Map<string, { fetch?: string; push: string[] }>();
  for (const line of listed.stdout.split(/\r?\n/)) {
    // A partial clone has its filter after the direction.
    const [, name, url, direction] = /^(.+?)\t(.*) \((fetch|push)\)(?: \[.*\])?$/.exec(line) ?? [];
    if (name === undefined || url === undefined) continue;
    const known = urls.get(name) ?? { push: [] };
    if (direction === 'fetch') known.fetch = url;
    else known.push.push(url);
    urls.set(name, known);
  }
  return [...urls].map(([name, { fetch, push }]) => ({
    name,
    fetchUrl: fetch,
    pushUrls: push,
    ghResolved: resolved.get(`remote.${name}.gh-resolved`),
  }));
}

interface BaseRemote {
  readonly name: string;
  /** Lowercase `owner/name`: the current one and, for a renamed repository, the remote's. */
  readonly repositoryNames: ReadonlySet<string>;
}

/**
 * The remote that `repo`, as `gh repo view` described it, was read from; undefined when the
 * clone does not say. The URL of a renamed repository still has the old name, so without a
 * remote of the current name this is the one `gh` picked.
 *
 * @example
 * findBaseRemote(await readRemotes(git), repo)?.name; // 'upstream'
 */
export function findBaseRemote(
  remotes: readonly GitRemote[],
  repo: GithubRepo
): BaseRemote | undefined {
  const host = canonicalHost(new URL(repo.url).hostname);
  const currentName = repo.nameWithOwner.toLowerCase();
  const read = remotes.flatMap((remote) => {
    const address = readAddress(remote);
    const isElsewhere = address !== undefined && address.host !== host && !address.isSsh;
    return isElsewhere ? [] : [{ ...remote, address }];
  });

  const named = read.find(({ fetchUrl }) => fetchUrl && repositoryName(fetchUrl) === currentName);
  if (named) return { name: named.name, repositoryNames: new Set([currentName]) };

  const candidates = read
    .flatMap(({ address, ...remote }) => (address ? [{ ...remote, address }] : []))
    .sort((left, right) => remoteRank(right.name) - remoteRank(left.name));
  const resolved = candidates.find(({ ghResolved }) => ghResolved);
  if (resolved && resolved.ghResolved !== 'base') return undefined;
  const picked = resolved ?? candidates[0];
  if (!picked) return undefined;
  // An SSH host can be an alias from `~/.ssh/config` for this host, or another one that `gh`
  // passes over. It is clear which when there is no other remote `gh` could have picked.
  const isCertain = resolved || picked.address.host === host || candidates.length === 1;
  if (!isCertain) return undefined;
  return { name: picked.name, repositoryNames: new Set([currentName, picked.address.name]) };
}

/** Lowercase `owner/name` out of `https://host/owner/name.git`, `git@host:owner/name` or a path. */
export function repositoryName(url: string): string | undefined {
  const match = /([^/\\:]+)[/\\]([^/\\:]+?)(?:\.git)?[/\\]?$/.exec(url);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

/** `gh` puts these names first and keeps the others in Git's order. */
function remoteRank(name: string): number {
  return ['origin', 'github', 'upstream'].indexOf(name.toLowerCase());
}

interface RepositoryAddress {
  readonly host: string;
  readonly isSsh: boolean;
  readonly name: string;
}

/** What `gh` reads out of a remote; undefined for one it skips, such as a path. */
function readAddress({ fetchUrl, pushUrls }: GitRemote): RepositoryAddress | undefined {
  // `gh` keeps the last push URL, and reads it only when the fetch URL names no repository.
  for (const url of [fetchUrl, pushUrls.at(-1)]) {
    const address = url === undefined ? undefined : parseAddress(url);
    if (address) return address;
  }
  return undefined;
}

function parseAddress(url: string): RepositoryAddress | undefined {
  const isScpLike = !url.includes('://') && url.includes(':') && !url.includes('\\');
  const absolute = isScpLike ? `ssh://${url.replace(':', '/')}` : url;
  if (!URL.canParse(absolute)) return undefined;
  const { protocol, hostname, pathname } = new URL(absolute);
  const name = repositoryName(pathname);
  const segments = pathname.split('/').filter(Boolean);
  if (!hostname || !name || segments.length !== 2) return undefined;
  return { host: canonicalHost(hostname), isSsh: /^(git\+)?ssh:$/.test(protocol), name };
}

function canonicalHost(host: string): string {
  return host.toLowerCase().replace(/^(www|ssh)\.(?=github\.com$)/, '');
}
