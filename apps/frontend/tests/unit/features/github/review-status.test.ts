import { describe, expect, it } from 'bun:test';

import type { GithubPrDetail, GithubReviewState } from '@mangostudio/shared/github';
import { en } from '@mangostudio/shared/i18n';

import { reviewStatusLabel } from '../../../../src/features/github/lib/review-status';

type Case = readonly [
  decision: GithubPrDetail['reviewDecision'],
  states: readonly GithubReviewState[],
  expected: string,
];

const CASES: readonly Case[] = [
  [null, [], 'No review yet'],
  [null, ['APPROVED'], 'Approved'],
  [null, ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'], 'Changes requested'],
  [null, ['COMMENTED', 'APPROVED'], 'Approved'],
  [null, ['DISMISSED', 'COMMENTED'], 'Has review comments'],
  [null, ['DISMISSED'], 'Review dismissed'],
  // A review its author has not submitted yet.
  [null, ['PENDING'], 'No review yet'],
  // GitHub counts only the reviewers a branch rule accepts, so its decision wins.
  ['REVIEW_REQUIRED', ['APPROVED'], 'Review required'],
];

describe('reviewStatusLabel', () => {
  it.each(CASES)('reads decision %p with reviews %p as %p', (reviewDecision, states, expected) => {
    const latestReviews = states.map((state) => ({ state }));
    expect(reviewStatusLabel({ reviewDecision, latestReviews }, en.github)).toBe(expected);
  });
});
