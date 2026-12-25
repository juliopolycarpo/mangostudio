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
