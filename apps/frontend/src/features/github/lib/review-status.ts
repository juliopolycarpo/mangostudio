import type { GithubPrDetail, GithubReviewState } from '@mangostudio/shared/github';
import type { Messages } from '@mangostudio/shared/i18n';

/**
 * Where the reviews of a pull request stand, in the user's language.
 *
 * GitHub decides only where a branch rule requires reviews. Elsewhere
 * `reviewDecision` is null whatever the reviewers said, so their latest reviews
 * answer instead: one request for changes outweighs any approval, as in
 * GitHub's own decision.
 *
 * @example
 * reviewStatusLabel({ reviewDecision: null, latestReviews: [] }, t.github); // 'No review yet'
 */
export function reviewStatusLabel(
  {
    reviewDecision,
    latestReviews,
  }: {
    readonly reviewDecision: GithubPrDetail['reviewDecision'];
    readonly latestReviews: ReadonlyArray<{ readonly state: GithubReviewState }>;
  },
  labels: Messages['github']
): string {
  if (reviewDecision) return labels.reviewDecision[reviewDecision];
  const states = new Set(latestReviews.map((review) => review.state));
  for (const verdict of ['CHANGES_REQUESTED', 'APPROVED'] as const) {
    if (states.has(verdict)) return labels.reviewDecision[verdict];
  }
  for (const state of ['COMMENTED', 'DISMISSED'] as const) {
    if (states.has(state)) return labels.reviewWithoutVerdict[state];
  }
  return labels.reviewDecisionNone;
}
