import Type, { type Static } from 'typebox';

import { RepoKeySchema } from '../realtime/schemas';
import { ReadonlyArraySchema } from '../schema-helpers';
import { GIT_BATCH_STATE_MAX_CHAT_IDS } from './limits';

export const GitFileStatusSchema = Type.Union([
  Type.Literal('modified'),
  Type.Literal('added'),
  Type.Literal('deleted'),
  Type.Literal('renamed'),
  Type.Literal('copied'),
  Type.Literal('untracked'),
  Type.Literal('conflicted'),
  Type.Literal('type-changed'),
]);

export const GitFileChangeSchema = Type.Object({
  path: Type.String(),
  status: GitFileStatusSchema,
  oldPath: Type.Optional(Type.String()),
  /**
   * On an unstaged submodule. `new-commits`: it is on another commit than the index
   * names, which staging records. `own-changes`: only files inside it changed, and this
   * repository can neither stage nor discard those.
   */
  submodule: Type.Optional(Type.Union([Type.Literal('new-commits'), Type.Literal('own-changes')])),
});

export const GitBranchInfoSchema = Type.Object({
  name: Type.Union([Type.String(), Type.Null()]),
  detachedAt: Type.Optional(Type.String()),
  upstream: Type.Optional(Type.String()),
  /** The branch still names an upstream that this clone no longer has, so nothing counts as ahead of it. */
  upstreamGone: Type.Optional(Type.Literal(true)),
  ahead: Type.Number({ minimum: 0 }),
  behind: Type.Number({ minimum: 0 }),
  /**
   * Where `git push` sends the branch, only when that is not the upstream (or, on a
   * branch without one, not `origin`).
   */
  pushTarget: Type.Optional(
    Type.Object({
      /** The name of a remote, or its URL without the login. */
      remote: Type.String({ minLength: 1 }),
      /** Commits the target lacks; null when this clone has no record of the branch there. */
      unpushed: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    })
  ),
});

const GitFileChangesSchema = ReadonlyArraySchema(GitFileChangeSchema);

/**
 * What Git left waiting in the worktree. `am` is `git am`; `git rebase --apply`
 * is a `rebase`.
 */
const GitOperationSchema = Type.Object({
  kind: Type.Union([
    Type.Literal('merge'),
    Type.Literal('cherry-pick'),
    Type.Literal('revert'),
    Type.Literal('rebase'),
    Type.Literal('am'),
  ]),
  /**
   * A rebase or `git am` stopped on a commit it has not made. Only `--continue`
   * keeps that commit's author and message, so the hub refuses to commit or
   * stash here. Absent at an `edit` or `break` stop.
   */
  replaying: Type.Optional(Type.Literal(true)),
  /**
   * The stopped commit was made by hand. A cherry-pick or revert of several goes
   * on with `--continue` and has nothing to skip; `git am` and `git rebase --apply`
   * go on with `--skip`, which keeps that commit, and refuse `--continue`.
   */
  betweenCommits: Type.Optional(Type.Literal(true)),
});

export const GitStatusSchema = Type.Object({
  branch: GitBranchInfoSchema,
  staged: GitFileChangesSchema,
  unstaged: GitFileChangesSchema,
  untracked: GitFileChangesSchema,
  conflicted: GitFileChangesSchema,
  clean: Type.Boolean(),
  /**
   * The operation in progress, also on a clean tree. A merge with nothing staged
   * or conflicted still needs its commit, and no other field says so.
   */
  operation: Type.Optional(GitOperationSchema),
});

const GitOpenRepoStateSchema = Type.Object({
  state: Type.Literal('repo'),
  workdir: Type.String(),
  root: Type.String(),
  status: GitStatusSchema,
  /**
   * The `repo:<key>` realtime topic's key. Absent when the hub could not
   * resolve the repository's common directory; the panel then relies on
   * `git:<chatId>` alone.
   */
  repoKey: Type.Optional(RepoKeySchema),
});

export const GitRepoStateSchema = Type.Union([
  Type.Object({ state: Type.Literal('git-unavailable') }),
  Type.Object({ state: Type.Literal('no-workdir') }),
  Type.Object({ state: Type.Literal('not-a-repo'), workdir: Type.String() }),
  GitOpenRepoStateSchema,
]);

export const GitStateQuerySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
});

export const GitBatchStateRequestSchema = Type.Object({
  chatIds: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    maxItems: GIT_BATCH_STATE_MAX_CHAT_IDS,
    uniqueItems: true,
  }),
});

/**
 * The slim per-chat shape list surfaces render as badges. Deliberately not
 * `GitStatusSchema`: a 50-chat batch never needs per-file changes, only the
 * branch line and how much is dirty. A clean tree is `changedFileCount === 0`
 * rather than a second field that could disagree with it.
 *
 * The upstream's *name* is deliberately absent too — a badge shows how far a
 * branch has drifted, not what it tracks. `GET /git/state` carries
 * `branch.upstream` for the panel that does name it.
 */
export const GitSummarySchema = Type.Object({
  branch: Type.Union([Type.String(), Type.Null()]),
  detachedAt: Type.Optional(Type.String()),
  ahead: Type.Integer({ minimum: 0 }),
  behind: Type.Integer({ minimum: 0 }),
  changedFileCount: Type.Integer({ minimum: 0 }),
  workdir: Type.String(),
  /** Same key as `GitRepoState.repoKey`: chats that share it share one repository. */
  repoKey: Type.Optional(RepoKeySchema),
});

/**
 * A requested chat with no answer is simply absent from `states`. That covers
 * no workdir, not a repository, Git unavailable, a transient failure reading
 * the repository, and a chat this user cannot read — indistinguishable on
 * purpose: a batch response must not reveal whether a foreign chat id exists.
 */
export const GitBatchStateResponseSchema = Type.Object({
  states: Type.Record(Type.String({ minLength: 1 }), GitSummarySchema),
});

export const InitRepoBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
});

export const InitRepoResponseSchema = Type.Object({
  root: Type.String(),
});

const GitPathsSchema = Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1,
  uniqueItems: true,
});

function writePathsBodySchema<Extra extends Type.TProperties>(extra: Extra) {
  return Type.Union([
    Type.Object({
      chatId: Type.String({ minLength: 1 }),
      paths: GitPathsSchema,
      all: Type.Optional(Type.Literal(false)),
      ...extra,
    }),
    Type.Object({
      chatId: Type.String({ minLength: 1 }),
      all: Type.Literal(true),
      paths: Type.Optional(GitPathsSchema),
      ...extra,
    }),
  ]);
}

export const StagePathsBodySchema = writePathsBodySchema({
  /** Stages conflicted files that still have conflict markers, which is refused otherwise. */
  withConflictMarkers: Type.Optional(Type.Literal(true)),
});
export const UnstagePathsBodySchema = writePathsBodySchema({});

export const DiscardPathsBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  paths: GitPathsSchema,
  mode: Type.Union([Type.Literal('tracked'), Type.Literal('untracked')]),
});

// The first and last non-whitespace characters bound the trimmed title to
// 1..72 characters while still accepting harmless surrounding spaces.
const CommitTitleSchema = Type.String({
  pattern: '^[\\t ]*[^\\s\\r\\n](?:[^\\r\\n]{0,70}[^\\s\\r\\n])?[\\t ]*$',
});

/** The full object name Git prints for `%H`: SHA-1 or SHA-256, never abbreviated. */
const GitFullHashSchema = Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' });

/**
 * The detached commit the user agreed to leave behind without a branch, as the
 * `DETACHED_COMMITS` refusal reports it in `details.tip`. Refused again when
 * HEAD has moved to another such commit.
 */
export const GitAbandonCommitSchema = Type.Optional(GitFullHashSchema);

export const CommitBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  title: CommitTitleSchema,
  body: Type.Optional(Type.String()),
  /** The commit an amend replaces; refused when HEAD no longer points at it. */
  amend: Type.Optional(GitFullHashSchema),
});

export const CommitResponseSchema = Type.Object({
  hash: Type.String({ minLength: 1 }),
  subject: Type.String({ minLength: 1 }),
});

export const GenerateCommitMessageBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  model: Type.Optional(Type.String({ minLength: 1 })),
});

export const GenerateCommitMessageResponseSchema = Type.Object({
  title: Type.String(),
  body: Type.String(),
  truncated: Type.Boolean(),
});

export const StashSaveBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  message: Type.Optional(Type.String()),
  includeUntracked: Type.Optional(Type.Boolean()),
});

/**
 * A stash action names its entry by commit, never by position: every worktree of
 * a repository shares one stash stack, so a push from a terminal or an agent
 * renumbers the entries a client has on screen.
 */
function stashRefBodySchema() {
  return Type.Object({
    chatId: Type.String({ minLength: 1 }),
    hash: GitFullHashSchema,
  });
}

export const StashPopBodySchema = stashRefBodySchema();
export const StashApplyBodySchema = stashRefBodySchema();
export const StashDropBodySchema = stashRefBodySchema();

export const StashEntrySchema = Type.Object({
  /** The stash commit, which identifies the entry in every stash action. */
  hash: GitFullHashSchema,
  /** Where the entry was when the list was read. */
  index: Type.Integer({ minimum: 0 }),
  message: Type.String(),
  branch: Type.Optional(Type.String()),
});

export const StashListResponseSchema = Type.Object({
  stashes: ReadonlyArraySchema(StashEntrySchema),
});

const GitBranchNameSchema = Type.String({ minLength: 1, maxLength: 255 });
const GitCommitHashSchema = Type.String({ pattern: '^[0-9a-fA-F]{7,64}$' });

export const GitBranchSchema = Type.Object({
  name: GitBranchNameSchema,
  current: Type.Boolean(),
  upstream: Type.Optional(Type.String()),
  ahead: Type.Integer({ minimum: 0 }),
  behind: Type.Integer({ minimum: 0 }),
});

export const GitRemoteBranchSchema = Type.Object({
  name: GitBranchNameSchema,
  remote: GitBranchNameSchema,
  ref: Type.String({ minLength: 1, maxLength: 512 }),
});

export const GitBranchesResponseSchema = Type.Object({
  branches: ReadonlyArraySchema(GitBranchSchema),
  remotes: ReadonlyArraySchema(GitRemoteBranchSchema),
});

export const SwitchBranchBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  name: GitBranchNameSchema,
  abandonCommit: GitAbandonCommitSchema,
});

export const CheckoutRemoteBranchBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  remoteRef: Type.String({ minLength: 1, maxLength: 512 }),
  abandonCommit: GitAbandonCommitSchema,
});

export const CreateBranchBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  name: GitBranchNameSchema,
  /** Creates the branch at this commit and stays where HEAD is, instead of switching to it. */
  at: Type.Optional(GitFullHashSchema),
});

export const DeleteBranchBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  name: GitBranchNameSchema,
  /**
   * Deletes unmerged work: the branch tip the user agreed to lose, as the
   * `BRANCH_NOT_MERGED` refusal reports it in `details.tip`. Refused when the
   * branch has moved.
   */
  force: Type.Optional(GitFullHashSchema),
});

export const RenameBranchBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  name: GitBranchNameSchema,
  newName: GitBranchNameSchema,
});

export const GitHistoryQuerySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  cursor: Type.Optional(Type.String({ pattern: '^\\d{1,10}$' })),
});

export const GitCommitSummarySchema = Type.Object({
  hash: GitCommitHashSchema,
  // `%h` honors `core.abbrev`, which repositories may configure below 7.
  shortHash: Type.String({ minLength: 4 }),
  subject: Type.String(),
  author: Type.String(),
  authoredAt: Type.String({ format: 'date-time' }),
  refs: ReadonlyArraySchema(Type.String()),
  changedFiles: Type.Integer({ minimum: 0 }),
  additions: Type.Integer({ minimum: 0 }),
  deletions: Type.Integer({ minimum: 0 }),
});

export const GitHistoryResponseSchema = Type.Object({
  commits: ReadonlyArraySchema(GitCommitSummarySchema),
  nextCursor: Type.Optional(Type.String({ pattern: '^\\d{1,10}$' })),
});

export const GitCommitQuerySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  hash: GitCommitHashSchema,
});

export const GitCommitFileSchema = Type.Object({
  path: Type.String(),
  oldPath: Type.Optional(Type.String()),
  status: GitFileStatusSchema,
  additions: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  deletions: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
});

export const GitCommitDetailsResponseSchema = Type.Object({
  commit: GitCommitSummarySchema,
  files: ReadonlyArraySchema(GitCommitFileSchema),
});

export const GitDiffQuerySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  /**
   * Where a renamed or copied file came from, as status and commit details list
   * it. Without it the diff shows the whole file as added.
   */
  oldPath: Type.Optional(Type.String({ minLength: 1 })),
  staged: Type.Optional(Type.Boolean()),
  commit: Type.Optional(GitCommitHashSchema),
});

/**
 * How an unmerged path conflicts, named for the two sides Git keeps: `us` is
 * `HEAD`, `them` is what is being merged, rebased or applied onto it.
 */
export const GitConflictKindSchema = Type.Union([
  Type.Literal('both-modified'),
  Type.Literal('both-added'),
  Type.Literal('deleted-by-us'),
  Type.Literal('deleted-by-them'),
  Type.Literal('added-by-us'),
  Type.Literal('added-by-them'),
  Type.Literal('both-deleted'),
]);

export const GitDiffResponseSchema = Type.Object({
  path: Type.String(),
  diff: Type.String(),
  binary: Type.Boolean(),
  /**
   * Present for an unmerged path. `diff` then compares the file on disk with the
   * `us` side, or with the `them` side when `us` has no version of it.
   */
  conflict: Type.Optional(GitConflictKindSchema),
});

export const GitFetchBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  prune: Type.Optional(Type.Boolean()),
});

export const GitRemoteBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
});

/**
 * `force` is the remote commit the push may replace, as the `HISTORY_DIVERGED`
 * refusal reports it in `details.tip`. A plain `--force` is not expressible on
 * the wire: the push is refused when the remote is at any other commit.
 */
export const GitPushBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  force: Type.Optional(GitFullHashSchema),
});

export const GitPushResponseSchema = Type.Object({
  ...GitOpenRepoStateSchema.properties,
  /** The remote that received the push, when it is one `GitBranchInfo.pushTarget` would name. */
  pushedTo: Type.Optional(Type.String({ minLength: 1 })),
});

export const GitHeadMessageResponseSchema = Type.Object({
  hash: GitFullHashSchema,
  title: Type.String(),
  body: Type.String(),
});

/**
 * A filesystem path on the machine that owns the repository, not a repository
 * pathspec: a worktree deliberately lives outside the repository root, so the
 * containment rules that guard `GitPathsSchema` do not apply here. The cap is
 * a sanity bound on what a caller may type, well above every platform's own
 * `PATH_MAX`.
 */
const GitWorktreePathSchema = Type.String({ minLength: 1, maxLength: 4096 });

/**
 * A single entry of `git worktree list`.
 *
 * `head` and `branch` are both nullable, for two different reasons: a bare
 * repository's entry carries neither, and a detached worktree carries a commit
 * but no branch. `branch` holds the short name (`feat/x`) rather than the
 * `refs/heads/feat/x` Git prints, so it matches `GitBranchSchema.name` — but it
 * is capped like a ref rather than like a branch name, because a ref Git
 * already accepted must render in the panel instead of failing validation.
 *
 * The lock and prune reasons are free text Git echoes back, and both are absent
 * rather than empty when the state applies without one.
 *
 * `isCurrent` marks the worktree the requesting chat resolves to, and
 * `boundByOtherChat` one that a different chat of the same user is working in
 * (at its root or in a directory below it). The server answers both because only
 * the server can compare two spellings of a path the way the runtime's
 * filesystem would (separators, symlinks, casing). They are the comparisons the
 * removal guard runs, so a worktree that is neither main, current, bound by
 * another chat nor locked is the only kind the server will remove: a client that
 * offers a delete for any other row is offering one it will refuse.
 */
export const GitWorktreeSchema = Type.Object({
  path: GitWorktreePathSchema,
  head: Type.Union([GitCommitHashSchema, Type.Null()]),
  branch: Type.Union([Type.String({ minLength: 1, maxLength: 512 }), Type.Null()]),
  isCurrent: Type.Boolean(),
  boundByOtherChat: Type.Boolean(),
  isMain: Type.Boolean(),
  isBare: Type.Boolean(),
  isDetached: Type.Boolean(),
  isLocked: Type.Boolean(),
  lockReason: Type.Optional(Type.String()),
  isPrunable: Type.Boolean(),
  prunableReason: Type.Optional(Type.String()),
});

export const GitWorktreeListResponseSchema = Type.Object({
  worktrees: ReadonlyArraySchema(GitWorktreeSchema),
});

/**
 * The two shapes of `git worktree add`, as a closed union rather than a
 * `branch` plus a `createBranch` flag: the mode picks the Git command
 * (`worktree add -b <branch> -- <path>` against `worktree add -- <path>
 * <branch>`), and a bag of optional fields would let a caller ask for a
 * combination neither command can express.
 */
function addWorktreeVariantSchema<Mode extends string>(mode: Mode) {
  return Type.Object({
    chatId: Type.String({ minLength: 1 }),
    path: GitWorktreePathSchema,
    mode: Type.Literal(mode),
    branch: GitBranchNameSchema,
  });
}

export const AddWorktreeBodySchema = Type.Union([
  addWorktreeVariantSchema('existing-branch'),
  addWorktreeVariantSchema('new-branch'),
]);

export const RemoveWorktreeBodySchema = Type.Object({
  chatId: Type.String({ minLength: 1 }),
  path: GitWorktreePathSchema,
  /** The entry's `head` as the client lists it; refused when the worktree has moved. */
  head: Type.Union([GitFullHashSchema, Type.Null()]),
  force: Type.Optional(Type.Boolean()),
  abandonCommit: GitAbandonCommitSchema,
});

export type GitFileStatus = Static<typeof GitFileStatusSchema>;
export type GitFileChange = Static<typeof GitFileChangeSchema>;
export type GitBranchInfo = Static<typeof GitBranchInfoSchema>;
export type GitOperation = Static<typeof GitOperationSchema>;
export type GitStatus = Static<typeof GitStatusSchema>;
export type GitRepoState = Static<typeof GitRepoStateSchema>;
export type GitStateQuery = Static<typeof GitStateQuerySchema>;
export type GitBatchStateRequest = Static<typeof GitBatchStateRequestSchema>;
export type GitSummary = Static<typeof GitSummarySchema>;
export type GitBatchStateResponse = Static<typeof GitBatchStateResponseSchema>;
export type InitRepoBody = Static<typeof InitRepoBodySchema>;
export type InitRepoResponse = Static<typeof InitRepoResponseSchema>;
export type StagePathsBody = Static<typeof StagePathsBodySchema>;
export type UnstagePathsBody = Static<typeof UnstagePathsBodySchema>;
export type DiscardPathsBody = Static<typeof DiscardPathsBodySchema>;
export type CommitBody = Static<typeof CommitBodySchema>;
export type CommitResponse = Static<typeof CommitResponseSchema>;
export type GenerateCommitMessageBody = Static<typeof GenerateCommitMessageBodySchema>;
export type GenerateCommitMessageResponse = Static<typeof GenerateCommitMessageResponseSchema>;
export type StashSaveBody = Static<typeof StashSaveBodySchema>;
export type StashPopBody = Static<typeof StashPopBodySchema>;
export type StashApplyBody = Static<typeof StashApplyBodySchema>;
export type StashDropBody = Static<typeof StashDropBodySchema>;
export type StashEntry = Static<typeof StashEntrySchema>;
export type StashListResponse = Static<typeof StashListResponseSchema>;
export type GitBranch = Static<typeof GitBranchSchema>;
export type GitRemoteBranch = Static<typeof GitRemoteBranchSchema>;
export type GitBranchesResponse = Static<typeof GitBranchesResponseSchema>;
export type SwitchBranchBody = Static<typeof SwitchBranchBodySchema>;
export type CheckoutRemoteBranchBody = Static<typeof CheckoutRemoteBranchBodySchema>;
export type CreateBranchBody = Static<typeof CreateBranchBodySchema>;
export type DeleteBranchBody = Static<typeof DeleteBranchBodySchema>;
export type RenameBranchBody = Static<typeof RenameBranchBodySchema>;
export type GitHistoryQuery = Static<typeof GitHistoryQuerySchema>;
export type GitCommitSummary = Static<typeof GitCommitSummarySchema>;
export type GitHistoryResponse = Static<typeof GitHistoryResponseSchema>;
export type GitCommitQuery = Static<typeof GitCommitQuerySchema>;
export type GitCommitFile = Static<typeof GitCommitFileSchema>;
export type GitCommitDetailsResponse = Static<typeof GitCommitDetailsResponseSchema>;
export type GitDiffQuery = Static<typeof GitDiffQuerySchema>;
export type GitConflictKind = Static<typeof GitConflictKindSchema>;
export type GitDiffResponse = Static<typeof GitDiffResponseSchema>;
export type GitFetchBody = Static<typeof GitFetchBodySchema>;
export type GitRemoteBody = Static<typeof GitRemoteBodySchema>;
export type GitPushBody = Static<typeof GitPushBodySchema>;
export type GitPushResponse = Static<typeof GitPushResponseSchema>;
export type GitHeadMessageResponse = Static<typeof GitHeadMessageResponseSchema>;
export type GitWorktree = Static<typeof GitWorktreeSchema>;
export type GitWorktreeListResponse = Static<typeof GitWorktreeListResponseSchema>;
export type AddWorktreeBody = Static<typeof AddWorktreeBodySchema>;
export type RemoveWorktreeBody = Static<typeof RemoveWorktreeBodySchema>;
