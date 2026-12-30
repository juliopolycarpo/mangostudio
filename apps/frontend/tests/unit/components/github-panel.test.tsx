/**
 * The GitHub rail panel across every state its data can be in.
 *
 * The degradation matrix is the point. Four of the six states here are 200s
 * carrying a `state` rather than errors — a checkout with no GitHub remote is a
 * successful read of a repository that has nothing to say — and the panel has
 * exactly one renderer for all four. A test per state is how that stays true:
 * the first time the pull request list grows a fifth explanation the inbox does
 * not have, somebody who is simply logged out gets two different sentences
 * depending on which half of the panel they are looking at.
 */

import { describe, expect, it } from 'bun:test';

import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { GithubPanel } from '../../../src/features/github/components/GithubPanel';
import { requestGithubCreatePr } from '../../../src/features/github/lib/github-panel-request';
import {
  RAIL_PANEL_REQUEST_WINDOW_MS,
  requestRailPanel,
} from '../../../src/features/workspace/rail/rail-panel-request';
import { AppContext } from '../../../src/lib/app-context';
import { act, flushAsyncRender } from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
import {
  advanceTimersByTimeAsync,
  restoreRealTimers,
  useFakeTimers,
} from '../../support/harness/timers';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

const CHAT_ID = 'chat-1';
const WORKDIR = '/srv/projects/mango';

const REPO = {
  nameWithOwner: 'mango/studio',
  defaultBranch: 'main',
  url: 'https://github.com/mango/studio',
};

const PR = {
  number: 942,
  title: 'Build the GitHub rail panel',
  url: 'https://github.com/mango/studio/pull/942',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat/github-panel',
  baseRefName: 'main',
  updatedAt: '2026-08-25T00:00:00Z',
  author: { login: 'alice' },
  labels: [],
  reviewDecision: null,
  checks: { passed: 3, failed: 1, pending: 0, total: 4 },
};

const INBOX_ITEM = {
  number: 17,
  title: 'Tighten the runtime probe cache',
  url: 'https://github.com/mango/runtime/pull/17',
  state: 'OPEN',
  isDraft: false,
  updatedAt: '2026-08-25T00:00:00Z',
  author: { login: 'bob' },
  labels: [],
  repository: { nameWithOwner: 'mango/runtime' },
};

/** A repository the chat is bound to, so the "This repo" half has something to be about. */
const GIT_REPO_STATE = {
  state: 'repo',
  workdir: WORKDIR,
  root: WORKDIR,
  status: {
    branch: {
      name: 'feat/github-panel',
      upstream: 'origin/feat/github-panel',
      ahead: 0,
      behind: 0,
    },
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    clean: true,
  },
};

interface ScenarioOverrides {
  readonly inbox?: unknown;
  readonly prs?: unknown;
  readonly gitState?: unknown;
  /** Inbox response keyed under this environment instead of the default local one. */
  readonly inboxEnvironmentId?: string;
  /** Answers the pull request list with this HTTP status instead of 200. */
  readonly prsStatus?: number;
  /** Holds the pull request list's answer back until this settles. */
  readonly prsHeldUntil?: Promise<void>;
}

/** The pull request list's request, as the default scenario keys it. */
const PRS_PATH = `/api/github/prs?chatId=${CHAT_ID}&filter=open`;

/** A response body the pull request list reads as a failure, not as data. */
const PRS_SERVER_ERROR = { error: 'gh exploded', code: 'INTERNAL_ERROR' };

const OK_PRS_WRITABLE = {
  state: 'ok',
  cachedAt: Date.now(),
  canMutate: true,
  repo: REPO,
  prs: [PR],
};

/** The app context every panel test renders under; only what `useApp()` reads here. */
function fakeApp(
  overrides: { chats?: readonly unknown[]; currentEnvironmentId?: string | null } = {}
) {
  return {
    chats: overrides.chats ?? [],
    currentEnvironmentId: overrides.currentEnvironmentId ?? null,
  } as never;
}

function installScenario(overrides: ScenarioOverrides = {}) {
  const inboxPath = overrides.inboxEnvironmentId
    ? `/api/github/inbox?environmentId=${overrides.inboxEnvironmentId}`
    : '/api/github/inbox';
  const scenario = createFetchScenario()
    .respondWithJson('GET', `/api/git/state?chatId=${CHAT_ID}`, {
      body: overrides.gitState ?? GIT_REPO_STATE,
    })
    .respondWithJson('GET', inboxPath, {
      body: overrides.inbox ?? { state: 'ok', cachedAt: Date.now(), items: [] },
    })
    .respondWithJson('GET', PRS_PATH, {
      status: overrides.prsStatus ?? 200,
      body: overrides.prs ?? {
        state: 'ok',
        cachedAt: Date.now(),
        canMutate: true,
        repo: REPO,
        prs: [],
      },
    })
    .install();

  const held = overrides.prsHeldUntil;
  const answer = scenario.fetchMock.getMockImplementation();
  if (held && answer) {
    // Only the list waits; the git state and the inbox answer as usual, so the
    // panel is mid-load for exactly the one read under test.
    scenario.fetchMock.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/api/github/prs')) await held;
      return answer(input, init);
    });
  }
  return scenario;
}

async function renderPanel(
  overrides: ScenarioOverrides = {},
  workdir: string | null = WORKDIR,
  app = fakeApp()
) {
  const scenario = installScenario(overrides);
  const result = await renderWithRouter(
    <AppContext value={app}>
      <GithubPanel chatId={CHAT_ID} workdir={workdir} />
    </AppContext>
  );
  // Both sections answer after the first paint, and each answer is a React
  // state update; settling them here keeps the act warnings out of whichever
  // file the runner happens to be on when they land.
  await flushAsyncRender();
  return { ...result, scenario };
}

describe('GithubPanel', () => {
  it('shows a loading state, not a skeleton, while the reads are in flight', async () => {
    const scenario = installScenario();
    try {
      // Rendered but deliberately not flushed: this is the only point at which
      // the in-flight state is observable. Rail panels use `EmptyState` for
      // loading rather than skeleton lines — `HubSkeletonLines` belongs to the
      // home hub, and importing it here would be a cross-feature reach.
      await renderWithRouter(
        <AppContext value={fakeApp()}>
          <GithubPanel chatId={CHAT_ID} workdir={WORKDIR} />
        </AppContext>
      );
      expect(screen.getAllByText('Reading GitHub context…').length).toBeGreaterThan(0);
      await flushAsyncRender();
    } finally {
      scenario.restore();
    }
  });

  it("reads the inbox from the chat's own environment, not the hub's", async () => {
    // A chat pinned to a remote environment: the review queue must ask that
    // machine's `gh`, not default to the hub's own local one.
    const app = fakeApp({
      chats: [{ id: CHAT_ID, environmentId: 'wsl-env' }],
    });
    const { scenario } = await renderPanel(
      {
        inboxEnvironmentId: 'wsl-env',
        inbox: { state: 'ok', cachedAt: Date.now(), items: [INBOX_ITEM] },
      },
      WORKDIR,
      app
    );
    try {
      // Resolves only because the mock is registered under the
      // `environmentId=wsl-env` query string above — an unscoped request would
      // hit the unregistered `/api/github/inbox` key and reject instead.
      expect(await screen.findByText('Tighten the runtime probe cache')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('renders both sections so the rail always has a shape', async () => {
    const { scenario } = await renderPanel();
    try {
      expect(screen.getByTestId('github-panel')).toBeInTheDocument();
      expect(screen.getByTestId('github-inbox-section')).toBeVisible();
      expect(screen.getByTestId('github-repo-section')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('says the chat has no folder rather than asking GitHub about one', async () => {
    // The one deterministic state on this panel: with no workdir there is no
    // repository, whatever `gh` would have answered.
    const { scenario } = await renderPanel({}, null);
    try {
      expect(
        await screen.findByText('Point this chat at a folder to see its pull requests and issues.')
      ).toBeVisible();
      // And the inbox is still there, because a review queue is not repo-scoped.
      expect(screen.getByTestId('github-inbox-section')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('lists pull requests with their check state', async () => {
    const { scenario } = await renderPanel({
      prs: { state: 'ok', cachedAt: Date.now(), canMutate: true, repo: REPO, prs: [PR] },
    });
    try {
      expect(await screen.findByText('Build the GitHub rail panel')).toBeVisible();
      expect(screen.getByText('#942')).toBeVisible();
      // One failed check outranks three passing ones.
      expect(screen.getByText('checks failing')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('lists the cross-repo review queue with the repository each row belongs to', async () => {
    const { scenario } = await renderPanel({
      inbox: { state: 'ok', cachedAt: Date.now(), items: [INBOX_ITEM] },
    });
    try {
      expect(await screen.findByText('Tighten the runtime probe cache')).toBeVisible();
      expect(screen.getByText('mango/runtime #17')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  /**
   * The explicit refresh button is meaningless if it just re-reads the API's
   * own ~60s cache: GitHub could have changed externally and the panel would
   * still show the same rows with a spinner in between. `refresh=true` is
   * what tells the server to bypass that cache for this one call.
   */
  it('asks the server to bypass its cache when the user presses refresh', async () => {
    const user = userEvent.setup();
    const { scenario } = await renderPanel({
      inbox: { state: 'ok', cachedAt: 1_000, items: [] },
    });
    try {
      expect(await screen.findByText('Nothing is waiting on your review.')).toBeVisible();
      scenario.respondWithJson('GET', '/api/github/inbox?refresh=true', {
        body: { state: 'ok', cachedAt: 2_000, items: [INBOX_ITEM] },
      });

      const inbox = within(screen.getByTestId('github-inbox-section'));
      await user.click(inbox.getByRole('button', { name: 'Refresh' }));

      // Resolves only because the mock is registered under the
      // `refresh=true` query string above — an unscoped refetch would hit the
      // already-registered plain `/api/github/inbox` key and repeat the empty
      // list instead.
      expect(await screen.findByText('Tighten the runtime probe cache')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('reports an empty review queue rather than an empty list', async () => {
    const { scenario } = await renderPanel();
    try {
      expect(await screen.findByText('Nothing is waiting on your review.')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('reports no matching pull requests under the active filter', async () => {
    const { scenario } = await renderPanel();
    try {
      expect(await screen.findByText('No pull requests match this filter.')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  // The four not-ok states, each on both halves of the panel: they are a shared
  // union in the contract precisely so both render the same sentence.
  const UNAVAILABLE = [
    ['gh-not-installed', 'GitHub CLI is not installed where this chat runs.'],
    ['not-authenticated', 'GitHub CLI is not signed in where this chat runs.'],
    ['no-remote', 'This repository has no remote.'],
    ['not-a-github-remote', 'This repository does not have a GitHub remote.'],
  ] as const;

  for (const [state, sentence] of UNAVAILABLE) {
    it(`explains ${state} on the repository section`, async () => {
      const { scenario } = await renderPanel({ prs: { state } });
      try {
        expect(await screen.findByText(sentence)).toBeVisible();
      } finally {
        scenario.restore();
      }
    });

    it(`explains ${state} on the review queue`, async () => {
      const { scenario } = await renderPanel({ inbox: { state } });
      try {
        expect(await screen.findByText(sentence)).toBeVisible();
      } finally {
        scenario.restore();
      }
    });
  }

  // `gh` missing or signed out is true of the whole machine, so the panel says
  // it once. The two repository-scoped states stay on the repository section.
  const MACHINE_LEVEL = [
    ['gh-not-installed', 'GitHub CLI is not installed where this chat runs.'],
    ['not-authenticated', 'GitHub CLI is not signed in where this chat runs.'],
  ] as const;

  for (const [state, sentence] of MACHINE_LEVEL) {
    it(`says ${state} once for the whole panel instead of once per section`, async () => {
      const { scenario } = await renderPanel({ inbox: { state }, prs: { state } });
      try {
        // `findByText` and `getByText` both throw on a second match, so this is
        // the assertion that the sentence is drawn exactly once.
        expect(await screen.findByText(sentence)).toBeVisible();
        expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible();
        // Neither half is drawn: no headers to collapse, no tabs, no filters, no
        // create button sitting live above a refusal.
        expect(screen.queryByTestId('github-inbox-section')).not.toBeInTheDocument();
        expect(screen.queryByTestId('github-repo-section')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Create pull request' })).toBeNull();
      } finally {
        scenario.restore();
      }
    });
  }

  it('brings both sections back once the refresh finds gh signed in', async () => {
    const user = userEvent.setup();
    const { scenario } = await renderPanel({ inbox: { state: 'not-authenticated' } });
    try {
      expect(
        await screen.findByText('GitHub CLI is not signed in where this chat runs.')
      ).toBeVisible();
      scenario.respondWithJson('GET', '/api/github/inbox?refresh=true', {
        body: { state: 'ok', cachedAt: 2_000, items: [INBOX_ITEM] },
      });

      await user.click(screen.getByRole('button', { name: 'Refresh' }));

      expect(await screen.findByText('Tighten the runtime probe cache')).toBeVisible();
      expect(screen.getByTestId('github-repo-section')).toBeVisible();
      expect(
        screen.queryByText('GitHub CLI is not signed in where this chat runs.')
      ).not.toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });

  it('asks the repository again too, although it had answered "not signed in"', async () => {
    const user = userEvent.setup();
    const signedOut = { state: 'not-authenticated' };
    const { scenario } = await renderPanel({ inbox: signedOut, prs: signedOut });
    try {
      scenario.respondWithJson('GET', '/api/github/inbox?refresh=true', {
        body: { state: 'ok', cachedAt: 2_000, items: [INBOX_ITEM] },
      });
      scenario.respondWithJson('GET', PRS_PATH, { body: OK_PRS_WRITABLE });

      await user.click(screen.getByRole('button', { name: 'Refresh' }));

      expect(await screen.findByText('Tighten the runtime probe cache')).toBeVisible();
      expect(await screen.findByText(PR.title)).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('says why the pull request could not be created', async () => {
    const user = userEvent.setup();
    const { scenario } = await renderPanel({
      gitState: {
        ...GIT_REPO_STATE,
        status: {
          ...GIT_REPO_STATE.status,
          branch: { name: 'feat/x', upstream: 'origin/feat/x', ahead: 0, behind: 0 },
        },
      },
    });
    try {
      scenario.respondWithJson('POST', '/api/github/pr', {
        status: 409,
        body: {
          error: 'Server text',
          code: 'GITHUB_WRITE_FAILED',
          details: { operation: 'create', reason: 'pull-request-exists' },
        },
      });
      await user.click(await screen.findByRole('button', { name: 'Create pull request' }));
      await user.click(await screen.findByRole('button', { name: 'Create pull request' }));

      expect(
        await screen.findByText(
          'The pull request could not be created. This branch already has an open pull request.'
        )
      ).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('says why the branch could not be pushed for a new pull request', async () => {
    const user = userEvent.setup();
    const { scenario } = await renderPanel({
      gitState: {
        ...GIT_REPO_STATE,
        status: { ...GIT_REPO_STATE.status, branch: { name: 'feat/x', ahead: 0, behind: 0 } },
      },
    });
    try {
      // The hub pushes, after it checked that a pull request can follow. The panel
      // sending a push of its own would reach the unregistered `/api/git/push`.
      scenario.respondWithJson('POST', '/api/github/pr', {
        status: 422,
        body: { error: 'Server text', code: 'AUTH_REQUIRED', details: { step: 'push' } },
      });
      await user.click(await screen.findByRole('button', { name: 'Create pull request' }));
      await user.click(
        await screen.findByRole('button', { name: 'Push the branch and create the pull request' })
      );

      expect(
        await screen.findByText(/^The branch could not be pushed.*credential helper/)
      ).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  describe('on the branch that pull requests merge into', () => {
    const ON_MAIN = {
      ...GIT_REPO_STATE,
      status: {
        ...GIT_REPO_STATE.status,
        branch: { name: 'main', upstream: 'origin/main', ahead: 1, behind: 0 },
      },
    };
    const MAIN_IS_BASE = { ...OK_PRS_WRITABLE, checkedOutBaseBranch: 'main' };

    it('says what to do instead of offering the form', async () => {
      const { scenario } = await renderPanel({ gitState: ON_MAIN, prs: MAIN_IS_BASE });
      try {
        expect(
          await screen.findByText(/^Pull requests merge into main.*create a new branch/)
        ).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Create pull request' })).toBeNull();

        act(() => {
          requestGithubCreatePr();
        });
        await flushAsyncRender();
        expect(screen.queryByLabelText('Title')).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('offers the form on a new branch the list does not know of yet', async () => {
      const { scenario } = await renderPanel({ prs: MAIN_IS_BASE });
      try {
        expect(await screen.findByRole('button', { name: 'Create pull request' })).toBeVisible();
      } finally {
        scenario.restore();
      }
    });

    it('says that nothing was pushed when the hub knows better than the panel', async () => {
      const user = userEvent.setup();
      const { scenario } = await renderPanel({ gitState: ON_MAIN });
      try {
        scenario.respondWithJson('POST', '/api/github/pr', {
          status: 409,
          body: {
            error: 'Server text',
            code: 'GITHUB_WRITE_FAILED',
            details: { operation: 'create', reason: 'head-is-base' },
          },
        });
        await user.click(await screen.findByRole('button', { name: 'Create pull request' }));
        await user.click(
          await screen.findByRole('button', { name: 'Push the branch and create the pull request' })
        );

        expect(await screen.findByText(/Nothing was pushed: .* Create a new branch/)).toBeVisible();
      } finally {
        scenario.restore();
      }
    });
  });

  it('keeps the review queue when only the repository has no remote', async () => {
    const { scenario } = await renderPanel({
      inbox: { state: 'ok', cachedAt: Date.now(), items: [INBOX_ITEM] },
      prs: { state: 'no-remote' },
    });
    try {
      // A repository-scoped state is not a reason to blank the queue: it must
      // not be hoisted to the panel.
      expect(await screen.findByText('This repository has no remote.')).toBeVisible();
      expect(screen.getByText('Tighten the runtime probe cache')).toBeVisible();
      expect(screen.getByTestId('github-inbox-section')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('hides the filters and the create button above a repository that cannot be read', async () => {
    const { scenario } = await renderPanel({ prs: { state: 'no-remote' } });
    try {
      expect(await screen.findByText('This repository has no remote.')).toBeVisible();
      const repo = within(screen.getByTestId('github-repo-section'));
      expect(repo.queryByRole('button', { name: 'Create pull request' })).toBeNull();
      expect(repo.queryByRole('button', { name: 'Open' })).toBeNull();
      // The tabs stay: switching to issues is still a way to look elsewhere.
      expect(repo.getByRole('tab', { name: 'Issues' })).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  it('shows the filters and the create button once the repository answers', async () => {
    const { scenario } = await renderPanel();
    try {
      const repo = within(screen.getByTestId('github-repo-section'));
      expect(await repo.findByRole('button', { name: 'Create pull request' })).toBeVisible();
      expect(repo.getByRole('button', { name: 'Open' })).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  /**
   * `readonly` consent grants `git` and refuses `shell`, so `gh` reads as
   * available while every write is refused by the runtime. The server says so
   * with `canMutate`, and the panel must stop offering the actions it knows
   * will fail — and say why, instead of leaving a gap that looks like a bug.
   */
  describe('on a machine that refuses GitHub writes', () => {
    const READ_ONLY_PRS = {
      state: 'ok',
      cachedAt: Date.now(),
      canMutate: false,
      repo: REPO,
      prs: [PR],
    };

    it('offers no create button, explains why, and ignores a create-pr request', async () => {
      const { scenario } = await renderPanel({ prs: READ_ONLY_PRS });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        expect(await repo.findByText('Build the GitHub rail panel')).toBeVisible();

        expect(repo.queryByRole('button', { name: 'Create pull request' })).toBeNull();
        expect(
          repo.getByText(
            'GitHub writes are turned off on this machine, so pull requests can only be read here.'
          )
        ).toBeVisible();

        act(() => {
          requestGithubCreatePr();
        });
        await flushAsyncRender();
        expect(screen.queryByLabelText('Title')).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('leaves the row menu without a checkout entry', async () => {
      const user = userEvent.setup();
      const { scenario } = await renderPanel({ prs: READ_ONLY_PRS });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        await repo.findByText('Build the GitHub rail panel');

        await user.click(repo.getByRole('button', { name: 'Open menu' }));

        // The read-only entries are still there: the menu is not what is refused.
        expect(await screen.findByText('Open in browser')).toBeVisible();
        expect(screen.queryByText('Check out this branch')).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('still offers both on a machine that allows writes', async () => {
      const user = userEvent.setup();
      const { scenario } = await renderPanel({ prs: { ...READ_ONLY_PRS, canMutate: true } });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        await repo.findByText('Build the GitHub rail panel');
        expect(repo.getByRole('button', { name: 'Create pull request' })).toBeVisible();

        await user.click(repo.getByRole('button', { name: 'Open menu' }));

        expect(await screen.findByText('Check out this branch')).toBeVisible();
      } finally {
        scenario.restore();
      }
    });
  });

  it('asks before a checkout leaves commits that no branch has', async () => {
    const user = userEvent.setup();
    const tip = 'e'.repeat(40);
    const { scenario } = await renderPanel({ prs: OK_PRS_WRITABLE });
    const bodies: unknown[] = [];
    const answer = scenario.fetchMock.getMockImplementation();
    if (!answer) throw new Error('(github-panel): expected an installed fetch scenario');
    scenario.fetchMock.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (!request.url.includes('/api/github/pr/checkout')) return answer(input, init);
      bodies.push(await request.json());
      return bodies.length === 1
        ? Response.json(
            { error: 'No branch.', code: 'DETACHED_COMMITS', details: { tip } },
            { status: 409 }
          )
        : Response.json({ state: 'ok', pr: PR });
    });
    try {
      const repo = within(screen.getByTestId('github-repo-section'));
      await repo.findByText('Build the GitHub rail panel');
      await user.click(repo.getByRole('button', { name: 'Open menu' }));
      await user.click(await screen.findByText('Check out this branch'));

      const dialog = await screen.findByRole('dialog', { name: 'These commits are on no branch' });
      expect(dialog).toHaveTextContent('eeeeeee');
      await user.click(within(dialog).getByRole('button', { name: 'Go on without a branch' }));
      await flushAsyncRender();

      expect(bodies).toEqual([
        { chatId: CHAT_ID, number: PR.number },
        { chatId: CHAT_ID, number: PR.number, abandonCommit: tip },
      ]);
    } finally {
      scenario.restore();
    }
  });

  it('names the Git operation that stops a pull request checkout', async () => {
    const user = userEvent.setup();
    const { scenario } = await renderPanel({ prs: OK_PRS_WRITABLE });
    const answer = scenario.fetchMock.getMockImplementation();
    if (!answer) throw new Error('(github-panel): expected an installed fetch scenario');
    scenario.fetchMock.mockImplementation((input, init) =>
      new Request(input, init).url.includes('/api/github/pr/checkout')
        ? Promise.resolve(
            Response.json(
              {
                error: 'The sentence of the hub.',
                code: 'GIT_OPERATION_UNFINISHED',
                details: { operation: 'rebase' },
              },
              { status: 409 }
            )
          )
        : answer(input, init)
    );
    try {
      const repo = within(screen.getByTestId('github-repo-section'));
      await repo.findByText('Build the GitHub rail panel');
      await user.click(repo.getByRole('button', { name: 'Open menu' }));
      await user.click(await screen.findByText('Check out this branch'));

      await screen.findByText(/^Branches cannot be switched while "git rebase" is in progress\./);
    } finally {
      scenario.restore();
    }
  });

  /**
   * "The list has not answered" and "the machine refuses writes" are different
   * facts. Only the second may take the create control away, and a palette
   * request must survive the first: consuming it while the list is still loading
   * or has failed opens nothing, says nothing, and never gets another chance.
   */
  describe('while the pull request list has not answered', () => {
    const LIST_ERROR = 'Pull requests could not be loaded.';
    const READ_ONLY_REASON =
      'GitHub writes are turned off on this machine, so pull requests can only be read here.';

    it('shows the failure and still offers the create button when the list errored', async () => {
      const { scenario } = await renderPanel({ prsStatus: 500, prs: PRS_SERVER_ERROR });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        expect(await repo.findByText(LIST_ERROR)).toBeVisible();

        // An errored list says nothing about consent, so it is not claimed as
        // a refusal; the runtime stays the authority on the press itself.
        expect(repo.getByRole('button', { name: 'Create pull request' })).toBeVisible();
        expect(repo.queryByText(READ_ONLY_REASON)).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('keeps a create request latched through a failed list and opens the form once it answers', async () => {
      const user = userEvent.setup();
      const { scenario } = await renderPanel({ prsStatus: 500, prs: PRS_SERVER_ERROR });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        await repo.findByText(LIST_ERROR);

        act(() => {
          requestGithubCreatePr();
        });
        await flushAsyncRender();
        // Nothing opened yet, and nothing was thrown away.
        expect(screen.queryByLabelText('Title')).toBeNull();

        scenario.respondWithJson('GET', `${PRS_PATH}&refresh=true`, { body: OK_PRS_WRITABLE });
        await user.click(repo.getByRole('button', { name: 'Refresh' }));

        expect(await screen.findByLabelText('Title')).toBeVisible();
      } finally {
        scenario.restore();
      }
    });

    it('drops the latched request once the list answers that writes are refused', async () => {
      const user = userEvent.setup();
      const { scenario } = await renderPanel({ prsStatus: 500, prs: PRS_SERVER_ERROR });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        await repo.findByText(LIST_ERROR);
        act(() => {
          requestGithubCreatePr();
        });

        scenario.respondWithJson('GET', `${PRS_PATH}&refresh=true`, {
          body: { ...OK_PRS_WRITABLE, canMutate: false },
        });
        await user.click(repo.getByRole('button', { name: 'Refresh' }));

        expect(await repo.findByText(READ_ONLY_REASON)).toBeVisible();
        expect(screen.queryByLabelText('Title')).toBeNull();
        expect(repo.queryByRole('button', { name: 'Create pull request' })).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('holds a create request, and offers no write control, while the list is still loading', async () => {
      const answer = Promise.withResolvers<void>();
      const { scenario } = await renderPanel({
        prs: OK_PRS_WRITABLE,
        prsHeldUntil: answer.promise,
      });
      try {
        const repo = within(screen.getByTestId('github-repo-section'));
        act(() => {
          requestGithubCreatePr();
        });
        await flushAsyncRender();

        expect(repo.queryByRole('button', { name: 'Create pull request' })).toBeNull();
        expect(repo.queryByText(READ_ONLY_REASON)).toBeNull();
        expect(screen.queryByLabelText('Title')).toBeNull();

        answer.resolve();
        expect(await screen.findByLabelText('Title')).toBeVisible();
      } finally {
        scenario.restore();
      }
    });
  });

  it('degrades each section on its own when a read fails', async () => {
    const { scenario } = await renderPanel({ inbox: undefined, prs: { state: 'no-remote' } });
    try {
      // The repository half explains itself while the inbox still lists nothing
      // waiting — neither section is a reason to blank the other.
      expect(await screen.findByText('This repository has no remote.')).toBeVisible();
      expect(screen.getByText('Nothing is waiting on your review.')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  /**
   * The command palette's "Create pull request" row reaches the panel through
   * this same channel. It has to open the form itself, not just the panel —
   * otherwise the row runs the same generic "open the panel" affordance a
   * sibling row already offers, under a label that promises more.
   */
  it('opens the create-pull-request form on a create-pr request', async () => {
    const { scenario } = await renderPanel();
    try {
      expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();

      act(() => {
        requestGithubCreatePr();
      });

      expect(await screen.findByLabelText('Title')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  /**
   * The palette handler fires `requestRailPanel('github')` and
   * `requestGithubCreatePr()` back to back, synchronously — the rail's own
   * state update hasn't committed yet, so this panel isn't mounted, and no
   * listener is on the channel, when the request goes out. Without a latch
   * the request is simply dropped: the panel opens on the pull requests tab
   * with the form closed, contradicting the row's own label.
   */
  it('opens the create-pull-request form on a request that arrived before the panel mounted', async () => {
    requestGithubCreatePr();

    const { scenario } = await renderPanel();
    try {
      expect(await screen.findByLabelText('Title')).toBeVisible();
    } finally {
      scenario.restore();
    }
  });

  /**
   * The create-pull-request latch is paired with the rail request. When the
   * rail never mounts inside its window the palette run is abandoned, and the
   * form must not pop open whenever the GitHub panel is next shown.
   */
  it('does not open the create form for a request whose rail request was dropped', async () => {
    useFakeTimers();
    requestGithubCreatePr();
    requestRailPanel('github');
    await advanceTimersByTimeAsync(RAIL_PANEL_REQUEST_WINDOW_MS);
    await restoreRealTimers();

    const { scenario } = await renderPanel();
    try {
      expect(await screen.findByRole('button', { name: 'Create pull request' })).toBeVisible();
      expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });

  /**
   * A detached checkout has no branch, and `gh pr create` needs one. Offering the button anyway means a form
   * fully filled out fails with a generic server error instead of never
   * appearing in the first place.
   */
  it('explains rather than offers pull request creation on a detached checkout', async () => {
    const { scenario } = await renderPanel({
      gitState: {
        ...GIT_REPO_STATE,
        status: {
          ...GIT_REPO_STATE.status,
          branch: { name: null, detachedAt: 'abc1234', ahead: 0, behind: 0 },
        },
      },
    });
    try {
      expect(await screen.findByText('Check out a branch to create a pull request.')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Create pull request' })).not.toBeInTheDocument();

      act(() => {
        requestGithubCreatePr();
      });

      expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });

  /**
   * `gh pr create` refuses a branch that is not fully pushed, so one that has an
   * upstream but sits ahead of it still needs the combined push-then-create
   * path — not just a branch with no upstream at all.
   */
  it('offers to push first when the branch has an upstream but is ahead of it', async () => {
    const { scenario } = await renderPanel({
      gitState: {
        ...GIT_REPO_STATE,
        status: {
          ...GIT_REPO_STATE.status,
          branch: {
            name: 'feat/github-panel',
            upstream: 'origin/feat/github-panel',
            ahead: 2,
            behind: 0,
          },
        },
      },
    });
    try {
      act(() => {
        requestGithubCreatePr();
      });

      expect(
        await screen.findByRole('button', { name: 'Push the branch and create the pull request' })
      ).toBeVisible();
    } finally {
      scenario.restore();
    }
  });
});
