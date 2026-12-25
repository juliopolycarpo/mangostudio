/**
 * GitHub panel mutations.
 *
 * Every one of these is a `gh` subprocess that changes something on GitHub, so
 * each is a plain function a mutation calls rather than a hook: the panel, the
 * palette and the branch list all reach for the same three writes, and only the
 * caller knows what to invalidate afterwards.
 */

import type {
  GithubCreatePrBody,
  GithubCreatePrResponse,
  GithubPrActionBody,
  GithubPrActionResponse,
  GithubPrCheckoutBody,
} from '@mangostudio/shared/github';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

/**
 * Opens a pull request for the chat's current branch.
 *
 * The response is a union, not a throw, for the four not-connected states — a
 * user can lose GitHub between opening the panel and pressing the button, and
 * that is a state to render, not an exception.
 *
 * @example
 * const result = await createPullRequest({ chatId, title: 'Fix the rail' });
 */
export function createPullRequest(body: GithubCreatePrBody): Promise<GithubCreatePrResponse> {
  return unwrapApi(client.api.github.pr.post(body));
}

/**
 * Takes a draft pull request out of draft.
 *
 * @example
 * await markPullRequestReady({ chatId, number: 942 });
 */
export function markPullRequestReady(body: GithubPrActionBody): Promise<GithubPrActionResponse> {
  return unwrapApi(client.api.github.pr.ready.post(body));
}

/**
 * Checks the pull request's head branch out in the chat's working directory.
 *
 * @example
 * await checkoutPullRequest({ chatId, number: 942 });
 */
export function checkoutPullRequest(body: GithubPrCheckoutBody): Promise<GithubPrActionResponse> {
  return unwrapApi(client.api.github.pr.checkout.post(body));
}

/**
 * Publishes the current branch, setting upstream when it has none.
 *
 * Lives here rather than in the Git feature because its only caller is the
 * panel's combined push-then-create action: `gh pr create` cannot ask where to
 * push an unpushed branch, because prompts are disabled on the runtime, and so
 * creating a pull request fails on exactly the branch you most want it on.
 * `POST /git/push` already picks `--set-upstream` when there is no upstream.
 *
 * @example
 * await pushCurrentBranch(chatId);
 */
export async function pushCurrentBranch(chatId: string): Promise<void> {
  await unwrapApi(client.api.git.push.post({ chatId }));
}
