/**
 * The pull request body `gh pr create` needs when the caller supplies none.
 *
 * It asks `git` on the machine the chat is pinned to, which is why it is here
 * rather than in the application layer.
 */

import { runGit } from '../../git/infrastructure/git-cli';
import type { GhRuntimeSelection } from './gh-cli';

/**
 * Where GitHub looks for the body it pre-fills a pull request with, in any case.
 * It documents no order between the folders; this is the one it documents for
 * community health files.
 */
const PR_TEMPLATE_PATHS = ['.github/', '', 'docs/'].flatMap((folder) =>
  ['.md', '.txt'].map((extension) => `${folder}pull_request_template${extension}`)
);

export interface PullRequestInputSource {
  readonly workdir: string;
  readonly selection: GhRuntimeSelection;
  readonly signal?: AbortSignal;
}

/**
 * The repository's pull request template, or an empty string when it has none.
 *
 * Read rather than passed to gh as `--template`: that flag supplies *starting
 * body text for the interactive editor* and does not combine with a
 * non-interactive `--body`, so the only way a template reaches a
 * prompt-disabled `gh pr create` is as body text the hub assembled itself.
 *
 * Git finds it, from the repository root: the chat may be open in a subfolder,
 * and a case-sensitive disk does not match names the way GitHub does.
 *
 * A missing template is the normal case for most repositories, so any failure
 * to read one is an empty body rather than a failed request.
 *
 * @example
 * const body = caller.body ?? (await readPullRequestTemplate({ workdir, selection }));
 */
export async function readPullRequestTemplate(source: PullRequestInputSource): Promise<string> {
  const options = {
    cwd: source.workdir,
    ...source.selection,
    ...(source.signal ? { signal: source.signal } : {}),
  };
  try {
    const pathspecs = PR_TEMPLATE_PATHS.map((path) => `:(top,icase)${path}`);
    const listed = await runGit(['ls-files', '--full-name', '--', ...pathspecs], options);
    const tracked = listed.stdout.split('\n').filter(Boolean);
    const template = PR_TEMPLATE_PATHS.flatMap((path) =>
      tracked.filter((candidate) => candidate.toLowerCase() === path)
    )[0];
    if (!template) return '';
    return (await runGit(['cat-file', 'blob', `:${template}`], options)).stdout;
  } catch {
    return '';
  }
}
