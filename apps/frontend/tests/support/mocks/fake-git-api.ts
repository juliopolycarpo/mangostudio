import type { GitBranch, GitCommitSummary, GitRepoState } from '@mangostudio/shared/git';

/**
 * A repository behind the hub's Git reads. A test changes it as a terminal
 * would, with no announcement, and counts what the panel asks for.
 */
export function createFakeGitApi() {
  const repository = {
    branch: 'main',
    branches: ['main'],
    commits: ['initial'],
    diffLine: 'first edit',
  };
  const reads = { state: 0, branches: 0, history: 0, diff: 0, worktrees: 0 };
  const answer = <T>(data: T) => Promise.resolve({ data, error: null });

  const state = (): GitRepoState => ({
    state: 'repo',
    workdir: '/srv/repo',
    root: '/srv/repo',
    status: {
      branch: { name: repository.branch, ahead: 0, behind: 0 },
      staged: [],
      unstaged: [{ path: 'app.txt', status: 'modified' }],
      untracked: [],
      conflicted: [],
      clean: false,
    },
  });
  const branch = (name: string): GitBranch => ({
    name,
    current: name === repository.branch,
    ahead: 0,
    behind: 0,
  });
  const commit = (subject: string, index: number): GitCommitSummary => ({
    hash: String(index).repeat(40),
    shortHash: String(index).repeat(7),
    subject,
    author: 'Fixture',
    authoredAt: '2026-01-01T00:00:00Z',
    refs: [],
    changedFiles: 0,
    additions: 0,
    deletions: 0,
  });

  const client = {
    api: {
      git: {
        state: { get: () => (reads.state++, answer(state())) },
        branches: {
          get: () => (
            reads.branches++,
            answer({ branches: repository.branches.map(branch), remotes: [] })
          ),
        },
        history: {
          get: () => (reads.history++, answer({ commits: repository.commits.map(commit) })),
        },
        diff: {
          get: () => (
            reads.diff++,
            answer({
              path: 'app.txt',
              diff: `diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -0,0 +1 @@\n+${repository.diffLine}\n`,
              binary: false,
            })
          ),
        },
        worktrees: { get: () => (reads.worktrees++, answer({ worktrees: [] })) },
      },
      github: {
        context: { get: () => answer({ state: 'no-remote' }) },
      },
    },
  };

  return { repository, reads, client };
}
