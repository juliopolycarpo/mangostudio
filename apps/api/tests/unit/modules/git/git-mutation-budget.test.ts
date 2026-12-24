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
  ['switch -- topic', (signal) => switchBranch(WORKDIR, 'topic', TARGET, signal)],
  ['switch -- topic', (signal) => checkoutRemoteBranch(WORKDIR, 'origin/topic', TARGET, signal)],
  ['stash push', (signal) => stashSave(WORKDIR, {}, TARGET, signal)],
  ['stash pop stash@{0}', (signal) => stashPop(WORKDIR, {}, TARGET, signal)],
  ['stash apply stash@{0}', (signal) => stashApply(WORKDIR, {}, TARGET, signal)],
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
      removeWorktree(WORKDIR, { path: '/wt', force: false }, TARGET, signal, noOtherChats),
  ],
];

describe('Git commands that rewrite a working tree', () => {
  it.each(TREE_WRITES)('gives `git %s` 60 s and no request signal', async (command, write) => {
    runtime = installFakeRecordingGitRuntime({ 'rev-parse': '/repo\n', worktree: WORKTREES });

    await write(new AbortController().signal);

    const call = runtime.calls.find(({ args }) => args.join(' ') === command);
    expect(call, runtime.calls.map(({ args }) => args.join(' ')).join('\n')).toMatchObject({
      timeoutMs: 60_000,
      signal: undefined,
    });
  });
});
