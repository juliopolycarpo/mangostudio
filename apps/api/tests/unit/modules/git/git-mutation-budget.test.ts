import { afterEach, describe, expect, it } from 'bun:test';

import {
  addWorktree,
  removeWorktree,
} from '../../../../src/modules/git/application/git-worktree-service';
import {
  checkoutRemoteBranch,
  discardPaths,
  stagePaths,
  stashApply,
  stashDrop,
  stashPop,
  stashSave,
  switchBranch,
} from '../../../../src/modules/git/application/git-write-service';
import {
  type FakeRecordingGitRuntime,
  installFakeRecordingGitRuntime,
} from '../../../support/fake-recording-git-runtime';

const TARGET = { userId: 'user-1', environmentId: 'devbox', chatId: 'chat-1' };
const WORKDIR = '/repo';
const noOtherChats = () => Promise.resolve([]);
const STASH = 'a'.repeat(40);
const WORKTREES = [
  'worktree /repo',
  'HEAD 1111111111111111111111111111111111111111',
  'branch refs/heads/main',
  '',
  'worktree /wt',
  'HEAD 1111111111111111111111111111111111111111',
  'branch refs/heads/topic',
  '',
  '',
].join('\0');

let runtime: FakeRecordingGitRuntime | undefined;

afterEach(() => {
  runtime?.restore();
  runtime = undefined;
});

/** Each write that rewrites a working tree, and the Git command that does it. */
const TREE_WRITES: ReadonlyArray<
  readonly [command: string, write: (signal: AbortSignal) => Promise<unknown>]
> = [
  ['add -A', (signal) => stagePaths(WORKDIR, { all: true }, TARGET, signal)],
  ['switch -- topic', (signal) => switchBranch(WORKDIR, { name: 'topic' }, TARGET, signal)],
  [
    'switch -- topic',
    (signal) => checkoutRemoteBranch(WORKDIR, { remoteRef: 'origin/topic' }, TARGET, signal),
  ],
  ['stash push', (signal) => stashSave(WORKDIR, {}, TARGET, signal)],
  [`stash apply ${STASH}`, (signal) => stashApply(WORKDIR, { hash: STASH }, TARGET, signal)],
  [`stash apply ${STASH}`, (signal) => stashPop(WORKDIR, { hash: STASH }, TARGET, signal)],
  ['stash drop stash@{0}', (signal) => stashPop(WORKDIR, { hash: STASH }, TARGET, signal)],
  ['stash drop stash@{0}', (signal) => stashDrop(WORKDIR, { hash: STASH }, TARGET, signal)],
  [
    'restore --worktree -- :(literal)a.txt',
    (signal) => discardPaths(WORKDIR, { paths: ['a.txt'], mode: 'tracked' }, TARGET, signal),
  ],
  [
    'worktree add -- /wt2 topic',
    (signal) =>
      addWorktree(
        WORKDIR,
        { path: '/wt2', mode: 'existing-branch', branch: 'topic' },
        TARGET,
        signal,
        noOtherChats
      ),
  ],
  [
    'worktree remove -- /wt',
    (signal) =>
      removeWorktree(
        WORKDIR,
        { path: '/wt', head: '1'.repeat(40), force: false },
        TARGET,
        signal,
        noOtherChats
      ),
  ],
];

describe('Git commands that rewrite a working tree', () => {
  it.each(TREE_WRITES)('gives `git %s` 60 s and no request signal', async (command, write) => {
    let stashReads = 0;
    runtime = installFakeRecordingGitRuntime({
      // The top of the stash moves between two reads, as after a real push.
      'rev-parse': (args) => {
        if (args.includes('refs/stash')) return `${String(++stashReads).repeat(40)}\n`;
        // No merge, cherry-pick or revert is in progress.
        return args.at(-1)?.endsWith('_HEAD') ? '' : '/repo\n';
      },
      worktree: WORKTREES,
      stash: `${STASH}\0stash@{0}\0On main: work\n`,
    });

    await write(new AbortController().signal);

    const call = runtime.calls.find(({ args }) => args.join(' ') === command);
    expect(call, runtime.calls.map(({ args }) => args.join(' ')).join('\n')).toMatchObject({
      timeoutMs: 60_000,
      signal: undefined,
    });
  });
});
