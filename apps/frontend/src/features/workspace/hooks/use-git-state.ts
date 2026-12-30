import {
  type AddWorktreeBody,
  type CheckoutRemoteBranchBody,
  type CreateBranchBody,
  type DiscardPathsBody,
  type GenerateCommitMessageResponse,
  type GitBranchesResponse,
  type GitCommitDetailsResponse,
  type GitDiffResponse,
  type GitHeadMessageResponse,
  type GitHistoryResponse,
  type GitPushBody,
  type GitPushResponse,
  type GitRepoState,
  type GitSummary,
  type GitWorktreeListResponse,
  type RemoveWorktreeBody,
  type StashListResponse,
  type SwitchBranchBody,
} from '@mangostudio/shared/git';
import {
  GIT_SCOPES,
  type GitScope,
  gitTopic,
  gitWriteScopes,
  isRepoKey,
  MAX_REALTIME_ACTIVE_TOPICS,
  parseRepoTopic,
  repoTopic,
} from '@mangostudio/shared/realtime';
import {
  type InvalidateOptions,
  notifyManager,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import { githubKeys } from '@/features/github/queries';
import { client } from '@/lib/api-client';
import { isReadAfterSubscribe } from '@/lib/realtime/read-after-subscribe';
import type { RealtimeSignal } from '@/lib/realtime/realtime-client';
import {
  useRealtimeInvalidation,
  useRealtimeInvalidations,
} from '@/lib/realtime/use-realtime-invalidation';
import { unwrapApi } from '@/lib/utils';

import {
  createGitInvalidationCoalescer,
  type GitInvalidationCoalescer,
} from './git-invalidation-coalescer';
import { createGitSummaryBatcher, type GitSummaryBatcher } from './git-summary-batcher';
import { githubContextKeys } from './use-github-context';

const gitStateKeys = {
  all: ['git-state'] as const,
  detail: (chatId: string) => [...gitStateKeys.all, chatId] as const,
};

// One entry per chat, not per request: a badge keeps its cached answer when the
// rows around it change, and a git write reaches it by chat id.
const gitSummaryKeys = {
  all: ['git-summary'] as const,
  detail: (chatId: string) => [...gitSummaryKeys.all, chatId] as const,
};

const gitStashKeys = {
  all: ['git-stashes'] as const,
  detail: (chatId: string) => [...gitStashKeys.all, chatId] as const,
};

const gitHeadMessageKeys = {
  all: ['git-head-message'] as const,
  detail: (chatId: string) => [...gitHeadMessageKeys.all, chatId] as const,
};

const gitBranchKeys = {
  all: ['git-branches'] as const,
  detail: (chatId: string) => [...gitBranchKeys.all, chatId] as const,
};

const gitHistoryKeys = {
  all: ['git-history'] as const,
  detail: (chatId: string) => [...gitHistoryKeys.all, chatId] as const,
};

const gitCommitKeys = {
  all: ['git-commit'] as const,
  detail: (chatId: string, hash: string) => [...gitCommitKeys.all, chatId, hash] as const,
};

const gitWorktreeKeys = {
  all: ['git-worktrees'] as const,
  detail: (chatId: string) => [...gitWorktreeKeys.all, chatId] as const,
};

const gitDiffKeys = {
  all: ['git-diff'] as const,
  detail: (chatId: string, input: GitDiffInput) =>
    [
      ...gitDiffKeys.all,
      chatId,
      input.path,
      input.oldPath ?? null,
      input.staged ?? false,
      input.commit ?? null,
    ] as const,
};

type GitPathSelection = { paths: string[] } | { all: true };
type GitStageInput = GitPathSelection & { withConflictMarkers?: true };
export type GitDiscardSelection = Pick<DiscardPathsBody, 'paths' | 'mode'>;
interface CommitInput {
  title: string;
  body?: string;
  /** The commit to replace. */
  amend?: string;
}
interface GenerateCommitMessageInput {
  model?: string;
}
interface StashSaveInput {
  message?: string;
  includeUntracked?: boolean;
}
interface StashRefInput {
  hash: string;
}
interface RenameBranchInput {
  name: string;
  newName: string;
}
interface DeleteBranchInput {
  name: string;
  /** The unmerged tip to delete. */
  force?: string;
}
export type AddWorktreeInput = Omit<AddWorktreeBody, 'chatId'>;
export type RemoveWorktreeInput = Omit<RemoveWorktreeBody, 'chatId'>;
export interface GitDiffInput {
  path: string;
  /** Where a renamed or copied file came from. */
  oldPath?: string;
  staged?: boolean;
  commit?: string;
}

function gitStateQueryOptions(chatId: string) {
  return queryOptions({
    queryKey: gitStateKeys.detail(chatId),
    queryFn: () => unwrapApi(client.api.git.state.get({ query: { chatId } })),
    // An edit made in an editor is announced by no realtime event, and coming back
    // from one often takes less than the stale time.
    refetchOnWindowFocus: 'always',
  });
}

export function invalidateGitState(queryClient: QueryClient, chatId: string): Promise<void> {
  // Delegating keeps every entry point into the state scope reaching the
  // chunk-keyed batched summaries too.
  return invalidateGitScopes(queryClient, chatId, ['state']);
}

/**
 * Every Git slice for one chat, for the one thing no `git:<chatId>` event
 * announces: the chat being repointed at another folder or another machine.
 *
 * Nothing in these keys but the chat id changes when that happens, so branches,
 * history and cached diffs all still describe the repository the chat has just
 * stopped pointing at.
 */
export function invalidateAllGitScopes(queryClient: QueryClient, chatId: string): Promise<void> {
  return invalidateGitScopes(queryClient, chatId, GIT_SCOPES);
}

/**
 * Reads the repository again every time the Repository panel opens. Git work in
 * the app's terminal or an editor announces nothing, so what is cached may
 * describe the repository as it was before. Slices with no reader yet (history,
 * a diff, stashes) are only marked, and read when they are next shown.
 *
 * GitHub is left out: a terminal does not move it often enough to ask it on
 * every open. A read already under way is joined, not restarted, since each
 * request counts against the hub's limit.
 */
export function useReadGitAgainOnOpen(chatId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    void invalidateChatGitScopes(
      queryClient,
      chatId,
      GIT_SCOPES.filter((scope) => scope !== 'github'),
      { cancelRefetch: false }
    );
  }, [queryClient, chatId]);
}

/**
 * Refetches exactly the Git slices a write can have changed.
 *
 * Exported for writes that live outside this module but move the same refs —
 * `gh pr checkout` is one — so they can name their scopes from
 * {@link gitWriteScopes} instead of invalidating the whole query client.
 *
 * @example
 * await invalidateGitScopes(queryClient, chatId, gitWriteScopes.checkoutRemote);
 */
export async function invalidateGitScopes(
  queryClient: QueryClient,
  chatId: string,
  scopes: readonly GitScope[]
): Promise<void> {
  await Promise.all([
    invalidateChatGitScopes(queryClient, chatId, scopes),
    invalidateGithubPanelForScopes(queryClient, scopes),
  ]);
}

/**
 * The `github` scope's panel reads, which are unscoped by chat and so are not a
 * chat's to invalidate. Callers that apply many chats at once call this once for
 * the lot: each call cancels and restarts the PR list's in-flight refetch, so one
 * per chat is one request per chat.
 *
 * `githubContextKeys` (the small branch-scoped context widget) stays per chat,
 * in {@link invalidateChatGitScopes}.
 *
 * The PR/issue/check/thread reads the GitHub panel itself renders live under
 * `githubKeys`, unscoped by chat because that is how every other caller already
 * invalidates them (see GithubRepoSection's own checkout handler). Without this,
 * a same-client write still looks right — it invalidates `githubKeys` explicitly
 * alongside the chat's scopes — but a second mounted client reachable only
 * through a realtime event would keep showing the pre-write panel state
 * indefinitely.
 */
function invalidateGithubPanelForScopes(
  queryClient: QueryClient,
  scopes: Iterable<GitScope>
): Promise<void> {
  return [...scopes].includes('github')
    ? queryClient.invalidateQueries({ queryKey: githubKeys.all })
    : Promise.resolve();
}

/** Every per-chat slice for `scopes`; everything `invalidateGitScopes` does but the GitHub panel. */
async function invalidateChatGitScopes(
  queryClient: QueryClient,
  chatId: string,
  scopes: readonly GitScope[],
  options?: InvalidateOptions
): Promise<void> {
  const keys = chatGitScopeKeys(chatId);
  await Promise.all(
    scopes
      .flatMap((scope) => keys[scope])
      .map((queryKey) => queryClient.invalidateQueries({ queryKey }, options))
  );
}

/** The query keys each scope covers for one chat. */
function chatGitScopeKeys(chatId: string): Record<GitScope, ReadonlyArray<readonly unknown[]>> {
  return {
    // The list badges are a slimmer read of the same state; invalidating a chat
    // that is on screen refetches its badge, and one scrolled away only goes
    // stale, to refresh when its row returns.
    state: [gitStateKeys.detail(chatId), gitSummaryKeys.detail(chatId)],
    stashes: [gitStashKeys.detail(chatId)],
    // Worktrees share the `branches` scope rather than owning one: which branch
    // is checked out where is exactly what a worktree write changes, and the
    // server publishes the same scope for both.
    branches: [gitBranchKeys.detail(chatId), gitWorktreeKeys.detail(chatId)],
    history: [gitHistoryKeys.detail(chatId)],
    commits: [[...gitCommitKeys.all, chatId]],
    diffs: [[...gitDiffKeys.all, chatId]],
    github: [[...githubContextKeys.all, chatId]],
  };
}

/**
 * The scopes a subscription ack has to refresh: those with a cached read that
 * may predate the subscribe frame. See `isReadAfterSubscribe`.
 */
function scopesToCatchUp(
  queryClient: QueryClient,
  chatId: string,
  requestedAt: number | undefined
): GitScope[] {
  const keys = chatGitScopeKeys(chatId);
  const mayPredate = (queryKey: readonly unknown[]) =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey })
      .some((query) => !isReadAfterSubscribe(query.state.dataUpdatedAt, requestedAt));
  return GIT_SCOPES.filter(
    // The GitHub panel's reads go with the `github` scope but not with a chat.
    (scope) => keys[scope].some(mayPredate) || (scope === 'github' && mayPredate(githubKeys.all))
  );
}

async function fetchGitSummaryChunk(
  chatIds: readonly string[]
): Promise<Record<string, GitSummary>> {
  const { states } = await unwrapApi(client.api.git.state.batch.post({ chatIds: [...chatIds] }));
  return states;
}

const gitSummaryBatchers = new WeakMap<QueryClient, GitSummaryBatcher>();

/**
 * One batcher per query client, shared by every surface that shows badges, so
 * the sidebar and a dashboard card that mount in the same turn leave as one
 * request rather than one each.
 */
function gitSummaryBatcherFor(queryClient: QueryClient): GitSummaryBatcher {
  let batcher = gitSummaryBatchers.get(queryClient);
  if (!batcher) {
    batcher = createGitSummaryBatcher(fetchGitSummaryChunk);
    gitSummaryBatchers.set(queryClient, batcher);
  }
  return batcher;
}

/**
 * Slim git badges for the chats a surface is showing, fetched through the
 * batched endpoint so N rows cost one request per
 * `GIT_BATCH_STATE_MAX_CHAT_IDS` ids instead of an N+1 fan-out of
 * `GET /git/state`.
 *
 * Pass the rows on screen, not the account: every id costs a `git status` on
 * the host. Each chat is cached on its own, so ids that leave the list keep their
 * badge for the cache's lifetime and a list that shifts by a few rows asks only
 * about the new ones. Reads that start together share a request.
 *
 * A missing key means the query is still loading; `null` means the server has
 * no answer for that chat (no workdir, not a repo, or not this user's).
 *
 * `includeCached` also returns every other badge the cache still holds. A list
 * that moves its window reports it after a short settle, and a row that comes
 * back into view in that gap would otherwise show no badge until the window
 * catches up, a flicker for an answer already in hand. Those entries are not
 * observed, so they are as old as when they were last on screen; they refresh
 * when their ids are asked for again.
 *
 * @example
 * const summaries = useBatchedGitSummaries(idsInView, { includeCached: true });
 */
export function useBatchedGitSummaries(
  chatIds: readonly string[],
  { includeCached = false }: { includeCached?: boolean } = {}
): Record<string, GitSummary | null> {
  const queryClient = useQueryClient();
  const uniqueChatIds = useUniqueChatIds(chatIds);
  const batcher = gitSummaryBatcherFor(queryClient);

  const queries = useMemo(
    () =>
      uniqueChatIds.map((chatId) => ({
        queryKey: gitSummaryKeys.detail(chatId),
        queryFn: () => batcher.load(chatId),
        staleTime: 30_000,
        // Only mounted queries refetch on focus, so this covers exactly the
        // rows on screen. List badges have no realtime topic of their own;
        // focus is their freshness signal even though the query client default
        // disables it.
        refetchOnWindowFocus: true,
      })),
    [uniqueChatIds, batcher]
  );

  // Stable identity plus a plain object: `useQueries` only structurally shares
  // the combined result (skipping re-renders on untouched chats) when the
  // combine function is referentially stable and the result is a plain
  // array/object — a Map or an inline arrow would defeat both layers.
  const combine = useCallback(
    (results: UseQueryResult<GitSummary | null>[]) => {
      const summaries: Record<string, GitSummary | null> = {};
      if (includeCached) {
        for (const query of queryClient.getQueryCache().findAll({ queryKey: gitSummaryKeys.all })) {
          const cached = query.state.data as GitSummary | null | undefined;
          const chatId = query.queryKey[1];
          if (cached !== undefined && typeof chatId === 'string') summaries[chatId] = cached;
        }
      }
      results.forEach((result, index) => {
        // A settled read answers even when it failed: the server omits chats it
        // has no answer for, and an errored request has none at all, so both
        // degrade to a resolved `null` rather than a permanent spinner.
        if (result.isPending) return;
        const chatId = uniqueChatIds[index];
        if (chatId !== undefined) summaries[chatId] = result.data ?? null;
      });
      return summaries;
    },
    [uniqueChatIds, includeCached, queryClient]
  );

  return useQueries({ queries, combine });
}

/**
 * The ids without duplicates, in the caller's order.
 *
 * The memo keys on the array's identity, which is why the callers memoize the
 * list they pass: the shell re-renders once per streamed token, and the dedupe
 * would otherwise run over the whole list on every one of them. A caller that
 * does pass a fresh array pays that pass but nothing worse — the record this
 * hook returns still holds its reference through `useQueries` structural
 * sharing.
 */
function useUniqueChatIds(chatIds: readonly string[]): string[] {
  return useMemo(() => [...new Set(chatIds)], [chatIds]);
}

export function useGitState(chatId: string) {
  return useQuery(gitStateQueryOptions(chatId));
}

/**
 * Keeps every mounted Git panel fresh across tabs and server-side workspace
 * changes. A subscription acknowledgement invalidates every slice read before
 * the subscribe frame, because events may have been missed until then.
 */
export function useGitRealtimeInvalidation(chatId: string): void {
  const queryClient = useQueryClient();

  const refresh = (signal: RealtimeSignal) => {
    // The realtime client dispatches only exact-topic matches to a listener,
    // so a git subscription has already narrowed the validated event's scopes.
    const scopes =
      signal.type === 'subscribed'
        ? scopesToCatchUp(queryClient, chatId, signal.requestedAt)
        : ((signal.message.scopes as readonly GitScope[] | undefined) ?? GIT_SCOPES);
    if (scopes.length === 0) return;
    return scheduleGitScopeInvalidation(queryClient, chatId, scopes);
  };

  useRealtimeInvalidation(gitTopic(chatId), 'git-state', refresh);

  // The same writes, announced for the whole repository: a commit or a pull
  // request made from a sibling chat, a linked worktree or a subdirectory never
  // reaches `git:<chatId>`. The key comes from the git state this panel already
  // holds, so a hub that does not issue one (or an older one that refuses the
  // topic) leaves the per-chat subscription above doing all the work.
  const repoKey = useCachedRepoKey(chatId);
  useRealtimeInvalidation(
    repoKey === undefined ? null : repoTopic(repoKey),
    `git-repo-panel:${chatId}`,
    refresh
  );
}

/**
 * The repo key of a chat's git state when one is cached. Reads the cache rather
 * than observing the query: the panel and breadcrumb that mount this hook own
 * the fetch, and a second observer here would be one more place that decides how
 * that query is fetched.
 */
function useCachedRepoKey(chatId: string): string | undefined {
  const queryClient = useQueryClient();
  return useSyncExternalStore(
    // Deferred as `useQuery` defers its own: the cache reports a change while
    // whichever component caused it is still rendering.
    (notify) => queryClient.getQueryCache().subscribe(notifyManager.batchCalls(notify)),
    () => {
      const state = queryClient.getQueryData<GitRepoState>(gitStateKeys.detail(chatId));
      const repoKey = state?.state === 'repo' ? state.repoKey : undefined;
      return repoKey !== undefined && isRepoKey(repoKey) ? repoKey : undefined;
    }
  );
}

/**
 * Keeps every chat in the sidebar's repositories fresh when a git or GitHub
 * write lands in any checkout of them.
 *
 * Subscribes to one `repo:<key>` topic per distinct repository among the rows
 * in view (`MAX_SIDEBAR_REPO_TOPICS` at most, nearest rows first), and
 * releases a topic when its last row leaves. A frame invalidates the per-chat
 * keys of every chat the cache knows in that repo, not only those in view: a
 * scrolled-away badge goes stale and refreshes when its row returns, while a
 * visible one refetches, all through one batched request.
 *
 * @example
 * useRepoRealtimeInvalidation(chatIdsInView, gitSummaries);
 */
export function useRepoRealtimeInvalidation(
  chatIdsInView: readonly string[],
  summaries: Readonly<Record<string, GitSummary | null>>
): void {
  const queryClient = useQueryClient();
  const topics = useMemo(
    () => repoTopicsForRows(chatIdsInView, summaries),
    [chatIdsInView, summaries]
  );

  useRealtimeInvalidations(topics, 'git-repo-sidebar', (topic, signal) => {
    const repoKey = parseRepoTopic(topic);
    if (repoKey === undefined) return;
    const cached = cachedChatsInRepo(queryClient, repoKey);
    if (signal.type === 'invalidate') {
      const scopes = (signal.message.scopes as readonly GitScope[] | undefined) ?? GIT_SCOPES;
      return Promise.all(
        cached.map(({ chatId }) => scheduleGitScopeInvalidation(queryClient, chatId, scopes))
      ).then(() => undefined);
    }
    // Same barrier as the panel's: only badges read after the frame was sent skip it.
    return Promise.all(
      cached
        .filter(({ dataUpdatedAt }) => !isReadAfterSubscribe(dataUpdatedAt, signal.requestedAt))
        .map(({ chatId }) => scheduleGitScopeInvalidation(queryClient, chatId, ['state']))
    ).then(() => undefined);
  });
}

/**
 * Repo topics the sidebar may hold, a quarter of what one socket can have active.
 *
 * The hub counts a topic until the client unsubscribes it, and the client keeps
 * a topic that left the view for a linger window. A fast scroll therefore holds
 * the set it left and the set it reached at once, and both sit beside every topic
 * the rest of the tab holds. Two sidebar sets at a quarter each leave half the
 * limit for those, and a frame the hub refuses over the limit is refused whole.
 */
export const MAX_SIDEBAR_REPO_TOPICS = Math.floor(MAX_REALTIME_ACTIVE_TOPICS / 4);

/** The topics for the rows in view: distinct repositories, in row order, bounded. */
function repoTopicsForRows(
  chatIdsInView: readonly string[],
  summaries: Readonly<Record<string, GitSummary | null>>
): string[] {
  const repoKeys = new Set<string>();
  for (const chatId of chatIdsInView) {
    const repoKey = summaries[chatId]?.repoKey;
    if (repoKey !== undefined && isRepoKey(repoKey)) repoKeys.add(repoKey);
    if (repoKeys.size === MAX_SIDEBAR_REPO_TOPICS) break;
  }
  return [...repoKeys].map((repoKey) => repoTopic(repoKey));
}

/** Every chat whose cached badge says it sits in `repoKey`, in view or not. */
function cachedChatsInRepo(
  queryClient: QueryClient,
  repoKey: string
): Array<{ chatId: string; dataUpdatedAt: number }> {
  const chats: Array<{ chatId: string; dataUpdatedAt: number }> = [];
  for (const query of queryClient.getQueryCache().findAll({ queryKey: gitSummaryKeys.all })) {
    const summary = query.state.data as GitSummary | null | undefined;
    const chatId = query.queryKey[1];
    if (summary?.repoKey === repoKey && typeof chatId === 'string') {
      chats.push({ chatId, dataUpdatedAt: query.state.dataUpdatedAt });
    }
  }
  return chats;
}

/** Hold time for frames that describe one write; see `createGitInvalidationCoalescer`. */
const GIT_FRAME_COALESCE_MS = 50;

const gitInvalidationCoalescers = new WeakMap<QueryClient, GitInvalidationCoalescer>();

/**
 * Invalidates a chat's git slices once however many realtime frames announced
 * the same write: the per-chat frame, the repository frame and every chat of the
 * repository that frame fans out to. One coalescer per query client.
 */
function scheduleGitScopeInvalidation(
  queryClient: QueryClient,
  chatId: string,
  scopes: readonly GitScope[]
): Promise<void> {
  let coalescer = gitInvalidationCoalescers.get(queryClient);
  if (!coalescer) {
    coalescer = createGitInvalidationCoalescer(
      (id, merged) => invalidateChatGitScopes(queryClient, id, [...merged]),
      GIT_FRAME_COALESCE_MS,
      // The GitHub panel is not a chat's: a repo frame names every chat of the
      // repository, and once per chat would restart the PR list's refetch each time.
      (windowScopes) => invalidateGithubPanelForScopes(queryClient, windowScopes)
    );
    gitInvalidationCoalescers.set(queryClient, coalescer);
  }
  return coalescer.schedule(chatId, scopes);
}

/**
 * A git write that refreshes the slices `gitWriteScopes[write]` says it can change, also when it
 * failed: a refused pull has already fetched, a commit hook may have edited files before it
 * refused, a stash can stop on a conflict, and a refusal can mean the list on screen is out of
 * date. The failure does not wait for that refresh, which may ask GitHub over a dead network.
 */
function useGitWrite<Result, Input = void>(
  chatId: string,
  write: keyof typeof gitWriteScopes,
  request: (input: Input) => Promise<Result>
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Input) => request(input),
    onSuccess: () => invalidateGitScopes(queryClient, chatId, gitWriteScopes[write]),
    onError: () => {
      void invalidateGitScopes(queryClient, chatId, gitWriteScopes[write]);
    },
  });
}

export function useInitRepo(chatId: string) {
  return useGitWrite(chatId, 'init', () => unwrapApi(client.api.git.init.post({ chatId })));
}

export function useStagePaths(chatId: string) {
  return useGitWrite(chatId, 'stage', (selection: GitStageInput) =>
    unwrapApi(client.api.git.stage.post({ chatId, ...selection }))
  );
}

export function useUnstagePaths(chatId: string) {
  return useGitWrite(chatId, 'unstage', (selection: GitPathSelection) =>
    unwrapApi(client.api.git.unstage.post({ chatId, ...selection }))
  );
}

export function useDiscardPaths(chatId: string) {
  return useGitWrite(chatId, 'discard', (input: GitDiscardSelection) =>
    unwrapApi(client.api.git.discard.post({ chatId, ...input }))
  );
}

export function useCommit(chatId: string) {
  return useGitWrite(chatId, 'commit', (input: CommitInput) =>
    unwrapApi(client.api.git.commit.post({ chatId, ...input }))
  );
}

export function useGenerateCommitMessage(chatId: string) {
  return useMutation({
    mutationFn: (input: GenerateCommitMessageInput = {}): Promise<GenerateCommitMessageResponse> =>
      unwrapApi(client.api.git['commit-message'].post({ chatId, ...input })),
  });
}

export function useGitStashes(chatId: string) {
  return useQuery({
    queryKey: gitStashKeys.detail(chatId),
    queryFn: (): Promise<StashListResponse> =>
      unwrapApi(client.api.git.stashes.get({ query: { chatId } })),
    // A push from a terminal is announced by no realtime event.
    refetchOnWindowFocus: true,
  });
}

export function useStashSave(chatId: string) {
  return useGitWrite(chatId, 'stashSave', (input: StashSaveInput) =>
    unwrapApi(client.api.git.stash.post({ chatId, ...input }))
  );
}

export function useStashPop(chatId: string) {
  return useGitWrite(chatId, 'stashPop', (input: StashRefInput) =>
    unwrapApi(client.api.git.stash.pop.post({ chatId, ...input }))
  );
}

export function useStashApply(chatId: string) {
  return useGitWrite(chatId, 'stashApply', (input: StashRefInput) =>
    unwrapApi(client.api.git.stash.apply.post({ chatId, ...input }))
  );
}

export function useStashDrop(chatId: string) {
  return useGitWrite(chatId, 'stashDrop', (input: StashRefInput) =>
    unwrapApi(client.api.git.stash.drop.post({ chatId, ...input }))
  );
}

export function useGitBranches(chatId: string) {
  return useQuery({
    queryKey: gitBranchKeys.detail(chatId),
    queryFn: (): Promise<GitBranchesResponse> =>
      unwrapApi(client.api.git.branches.get({ query: { chatId } })),
  });
}

export function useSwitchBranch(chatId: string) {
  return useGitWrite(chatId, 'switchBranch', (input: Omit<SwitchBranchBody, 'chatId'>) =>
    unwrapApi(client.api.git.branches.switch.post({ chatId, ...input }))
  );
}

export function useCreateBranch(chatId: string) {
  return useGitWrite(chatId, 'createBranch', (input: Omit<CreateBranchBody, 'chatId'>) =>
    unwrapApi(client.api.git.branches.post({ chatId, ...input }))
  );
}

export function useDeleteBranch(chatId: string) {
  return useGitWrite(chatId, 'deleteBranch', (input: DeleteBranchInput) =>
    unwrapApi(client.api.git.branches.delete({ chatId, ...input }))
  );
}

export function useRenameBranch(chatId: string) {
  return useGitWrite(chatId, 'renameBranch', (input: RenameBranchInput) =>
    unwrapApi(client.api.git.branches.rename.post({ chatId, ...input }))
  );
}

export function useCheckoutRemoteBranch(chatId: string) {
  return useGitWrite(chatId, 'checkoutRemote', (input: Omit<CheckoutRemoteBranchBody, 'chatId'>) =>
    unwrapApi(client.api.git.branches['checkout-remote'].post({ chatId, ...input }))
  );
}

export function useGitHistory(chatId: string) {
  return useInfiniteQuery({
    queryKey: gitHistoryKeys.detail(chatId),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }): Promise<GitHistoryResponse> => {
      const query = pageParam ? { chatId, cursor: pageParam } : { chatId };
      return unwrapApi(client.api.git.history.get({ query }));
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
}

export function useGitCommit(chatId: string, hash: string | null) {
  return useQuery({
    queryKey: gitCommitKeys.detail(chatId, hash ?? ''),
    enabled: hash !== null,
    queryFn: async (): Promise<GitCommitDetailsResponse> => {
      if (!hash) throw new Error('A commit hash is required.');
      return unwrapApi(client.api.git.commit.get({ query: { chatId, hash } }));
    },
  });
}

export function useGitDiff(chatId: string, input: GitDiffInput | null) {
  return useQuery({
    queryKey: gitDiffKeys.detail(chatId, input ?? { path: '' }),
    enabled: input !== null,
    queryFn: async (): Promise<GitDiffResponse> => {
      if (!input) throw new Error('A diff selection is required.');
      return unwrapApi(
        client.api.git.diff.get({
          query: { chatId, ...input },
        })
      );
    },
  });
}

interface RemoteMutationInput {
  prune?: boolean;
}

function useRemoteMutation(chatId: string, operation: 'fetch' | 'pull') {
  return useGitWrite(chatId, operation, async (input: RemoteMutationInput = {}) => {
    const endpoint = client.api.git[operation];
    const body = operation === 'fetch' ? { chatId, prune: input.prune } : { chatId };
    return unwrapApi(endpoint.post(body));
  });
}

export function useGitFetch(chatId: string) {
  return useRemoteMutation(chatId, 'fetch');
}

export function useGitPull(chatId: string) {
  return useRemoteMutation(chatId, 'pull');
}

export function useGitPush(chatId: string) {
  return useGitWrite(
    chatId,
    'push',
    ({ force }: Pick<GitPushBody, 'force'> = {}): Promise<GitPushResponse> =>
      unwrapApi(client.api.git.push.post({ chatId, ...(force && { force }) }))
  );
}

/**
 * The commit an amend would replace. Enabled only while amend mode is active so
 * the panel does not spawn a `git log` on every render of every chat.
 */
export function useGitHeadMessage(chatId: string, enabled: boolean) {
  const queryClient = useQueryClient();

  // Leaving amend mode discards the entry instead of parking it in the cache.
  // A commit, an amend, or a checkout moves HEAD without this query running, so
  // a retained success would prefill the form from a message that no longer
  // exists, and a retained failure would bounce the user straight back out of
  // amend mode before the retry it triggers could resolve.
  useEffect(() => {
    if (enabled) return;
    queryClient.removeQueries({ queryKey: gitHeadMessageKeys.detail(chatId) });
  }, [enabled, chatId, queryClient]);

  return useQuery({
    queryKey: gitHeadMessageKeys.detail(chatId),
    enabled,
    queryFn: (): Promise<GitHeadMessageResponse> =>
      unwrapApi(client.api.git['head-message'].get({ query: { chatId } })),
  });
}

/**
 * Every worktree of the chat's repository.
 *
 * No polling: worktrees change through this panel or through a terminal, and
 * the panel's reread on open, its Refresh and the `branches` invalidation cover
 * both. The stale window matches the rest of the panel's reads.
 *
 * @example
 * const { data } = useGitWorktrees(chatId); // data?.worktrees
 */
export function useGitWorktrees(chatId: string) {
  return useQuery({
    queryKey: gitWorktreeKeys.detail(chatId),
    queryFn: (): Promise<GitWorktreeListResponse> =>
      unwrapApi(client.api.git.worktrees.get({ query: { chatId } })),
    staleTime: 30_000,
  });
}

/**
 * Both worktree writes answer with the repository's refreshed list — the server
 * re-reads it inside the mutation lock — so the response is seeded into the
 * cache before the scopes are invalidated. The invalidation still revalidates
 * in the background, but the rows update from the answer the write already
 * carried instead of showing the pre-write list until a second
 * `git worktree list` returns from the runtime.
 */
function settleWorktreeWrite(
  queryClient: QueryClient,
  chatId: string,
  worktrees: GitWorktreeListResponse,
  scopes: readonly GitScope[]
): Promise<void> {
  queryClient.setQueryData(gitWorktreeKeys.detail(chatId), worktrees);
  return invalidateGitScopes(queryClient, chatId, scopes);
}

/** Creates a worktree; resolves with the repository's refreshed worktree list. */
export function useAddWorktree(chatId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddWorktreeInput): Promise<GitWorktreeListResponse> =>
      unwrapApi(client.api.git.worktrees.post({ chatId, ...input })),
    onSuccess: (worktrees) =>
      settleWorktreeWrite(queryClient, chatId, worktrees, gitWriteScopes.worktreeAdd),
    // A failed add can still have created the branch or the worktree.
    onError: () => invalidateGitScopes(queryClient, chatId, gitWriteScopes.worktreeAdd),
  });
}

/** Removes a worktree; resolves with the repository's refreshed worktree list. */
export function useRemoveWorktree(chatId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RemoveWorktreeInput): Promise<GitWorktreeListResponse> =>
      unwrapApi(client.api.git.worktrees.delete({ chatId, ...input })),
    onSuccess: (worktrees) =>
      settleWorktreeWrite(queryClient, chatId, worktrees, gitWriteScopes.worktreeRemove),
    // A refusal can mean the listed worktree has moved.
    onError: () => invalidateGitScopes(queryClient, chatId, gitWriteScopes.worktreeRemove),
  });
}
