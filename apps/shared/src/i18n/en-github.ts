import type { FeatureMessages } from './types';

/**
 * The English `github` keys the first paint does not read (the rest stay in `en.ts`).
 * The feature's lazy chunk imports this file, so the strings arrive with the code
 * that renders them (see `FeatureNamespace` in `types.ts`).
 */
export const messages: FeatureMessages<'github'> = {
  github: {
    loading: 'Reading GitHub context…',
    /**
     * The pull request badge vocabulary, keyed lowercase because its one caller
     * indexes it with `state.toLowerCase()` and it carries `draft`, which is not
     * a pull request state at all.
     */
    states: {
      open: 'Open',
      closed: 'Closed',
      merged: 'Merged',
      draft: 'Draft',
    },

    /**
     * Per-branch annotation in the branch list. Only `MERGED` earns a sentence
     * of its own. Says the pull request merged, not that deleting the branch
     * is safe — Git's own refusal on an unmerged tip is what decides that.
     */
    branchPr: {
      merged: 'merged',
    },

    /**
     * Keyed by the wire value of the four not-connected states so the panel can
     * index straight off the response instead of switching on it. One sentence
     * per state, and one hint that says what to do about it.
     */
    connection: {
      'gh-not-installed': 'GitHub CLI is not installed where this chat runs.',
      'not-authenticated': 'GitHub CLI is not signed in where this chat runs.',
      'no-remote': 'This repository has no remote.',
      'not-a-github-remote': 'This repository does not have a GitHub remote.',
    },
    // A hint that names a command to type does not spell it out: signing in puts
    // the command in a copyable box under the sentence, and `{command}` marks the
    // slot an inline command fills (see `GithubNotConnected`).
    connectionHint: {
      'gh-not-installed': 'Install the GitHub CLI on that machine, then refresh.',
      'not-authenticated': 'Run this on that machine, then refresh.',
      'no-remote': 'Add a remote with {command} on that machine, then refresh.',
      'not-a-github-remote': 'The GitHub panel only reads repositories hosted on GitHub.',
    },

    empty: {
      prs: 'No pull requests match this filter.',
      issues: 'No issues match this filter.',
      inbox: 'Nothing is waiting on your review.',
      checks: 'This pull request runs no checks.',
      threads: 'No review comments on this pull request.',
    },

    issueState: {
      OPEN: 'Open',
      CLOSED: 'Closed',
    },
    reviewDecision: {
      APPROVED: 'Approved',
      CHANGES_REQUESTED: 'Changes requested',
      REVIEW_REQUIRED: 'Review required',
    },
    /** Lives outside `reviewDecision`: "none" is a null, not a member of the union. */
    reviewDecisionNone: 'No review yet',
    /** Reviews that give no verdict, on a pull request GitHub makes no decision for. */
    reviewWithoutVerdict: {
      COMMENTED: 'Has review comments',
      DISMISSED: 'Review dismissed',
    },
    checkBucket: {
      pass: 'Passed',
      fail: 'Failed',
      pending: 'Running',
      skipping: 'Skipped',
      cancel: 'Cancelled',
    },
    mergeState: {
      BEHIND: 'Behind the base branch',
      BLOCKED: 'Merge blocked',
      CLEAN: 'Ready to merge',
      DIRTY: 'Conflicts with the base branch',
      DRAFT: 'Still a draft',
      HAS_HOOKS: 'Ready to merge, with repository hooks',
      UNKNOWN: 'Merge state unknown',
      UNSTABLE: 'Mergeable, but checks are failing',
    },
    mergeable: {
      MERGEABLE: 'No conflicts',
      CONFLICTING: 'Has conflicts',
      UNKNOWN: 'Checking for conflicts',
    },
    prFilter: {
      open: 'Open',
      mine: 'Mine',
      'review-requested': 'Review requested',
      all: 'All',
    },
    issueFilter: {
      open: 'Open',
      assigned: 'Assigned to me',
      mine: 'Created by me',
    },

    row: {
      number: '#{number}',
      draft: 'Draft',
      author: 'by {author}',
      bot: 'bot',
      diffStatOne: '+{additions} / -{deletions} across {files} file',
      diffStatOther: '+{additions} / -{deletions} across {files} files',
      assignees: 'Assigned to {assignees}',
      unassigned: 'Unassigned',
      labels: 'Labels',
    },

    createPr: {
      titleLabel: 'Title',
      titlePlaceholder: 'e.g. Fix redirect after sign-in',
      bodyLabel: 'Description',
      bodyPlaceholder: 'e.g. The redirect used an expired session',
      draftLabel: 'Create as a draft',
      submit: 'Create pull request',
      cancel: 'Cancel',
      success: 'Pull request #{number} created.',
      createdUnreadable:
        'The pull request was created, but its details could not be read back. Do not create it again.',
      openOnGithub: 'Open on GitHub',
      done: 'Done',
      pushHint:
        'The remote does not have all commits of this branch yet. They will be pushed before the pull request is opened.',
      pushError: 'The branch could not be pushed, so no pull request was created.',
      noBranch: 'Check out a branch to create a pull request.',
      onBaseBranch:
        'Pull requests merge into {branch}, which is checked out. To open one, create a new branch in the Repository panel first. Your commits come with it.',
      readOnly:
        'GitHub writes are turned off on this machine, so pull requests can only be read here.',
    },

    /**
     * The text the "review comments" action writes into the composer. It lives
     * in i18n like any other visible sentence: it is a message somebody reads
     * and edits before sending, not a wire format.
     */
    reviewTask: {
      heading: 'Address these unresolved review comments on {reference}:',
      withLine: '{path}:{line}',
      noLine: '{path}',
      comment: '{author}: {body}',
      unknownAuthor: 'someone',
      truncated:
        'This pull request has more review threads or comments than fit here — check {reference} on GitHub for the rest.',
    },

    staleness: {
      updated: 'Updated {relative}',
      refreshing: 'Refreshing…',
    },

    errors: {
      prs: 'Pull requests could not be loaded.',
      issues: 'Issues could not be loaded.',
      inbox: 'Your review queue could not be loaded.',
      checks: 'Checks could not be loaded.',
      threads: 'Review comments could not be loaded.',
      action: 'The GitHub action failed.',
    },

    markedReady: 'Pull request marked as ready for review.',
    writeFailed: {
      create: 'The pull request could not be created.',
      ready: 'The pull request could not be marked as ready for review.',
      checkout: 'The pull request branch could not be checked out.',
    },
    /** Follows a `writeFailed` sentence, except `applied-unreadable`, which stands alone. */
    writeReason: {
      'pull-request-exists': 'This branch already has an open pull request.',
      'no-commits': 'The branch has no commits that the base branch lacks.',
      'head-is-base':
        'Nothing was pushed: this is the branch the pull request would merge into. Create a new branch in the Repository panel first. Your commits come with it.',
      'base-unknown':
        'Nothing was pushed: this may be the branch the pull request would merge into, and no Git remote has the current name of the GitHub repository. Update its remote URL, or add a remote for it.',
      'branch-not-pushed': 'Push the branch to GitHub first.',
      'description-too-long':
        'The description is too long for the Windows machine this chat runs on. Shorten it to 29,000 characters or fewer.',
      'not-allowed':
        'The GitHub account signed in where this chat runs does not have permission for this.',
      'local-changes':
        'Files with uncommitted changes are in the way. Commit, stash or move them first.',
      'branch-in-other-worktree': 'The branch is checked out in another worktree.',
      'branch-diverged':
        'Your local copy of the branch has commits the pull request does not have, so it was not updated.',
      'applied-unreadable':
        'The change was made, but the pull request could not be read back. Refresh to see it.',
    },
  },
};
