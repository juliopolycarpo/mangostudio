import type { GithubCheckBucket, GithubPrDetailResponse } from '@mangostudio/shared/github';
import {
  useIsFetching,
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, MessageSquareQuote } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { EmptyState } from '@/components/ui/EmptyState';
import { MicroLabel } from '@/components/ui/MicroLabel';
import { Spinner } from '@/components/ui/Spinner';
import { StatusDot, type StatusDotTone } from '@/components/ui/StatusDot';
import { useToast } from '@/components/ui/Toast';
import {
  getComposerDraft,
  requestComposerFocus,
  setComposerDraft,
} from '@/features/chat/lib/composer-draft-store';
import { githubMessages } from '@/features/github/github-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';

import { markPullRequestReady } from '../api';
import { useForceRefresh } from '../hooks/use-force-refresh';
import { reviewStatusLabel } from '../lib/review-status';
import { reviewThreadsToTask } from '../lib/review-thread-task';
import { githubWriteErrorMessage } from '../lib/write-error-message';
import {
  githubKeys,
  githubPrChecksQueryOptions,
  githubPrDetailQueryOptions,
  githubPrThreadsQueryOptions,
} from '../queries';
import { GithubNotConnected } from './GithubNotConnected';
import { GithubRefreshButton, GithubStaleness } from './GithubStaleness';

interface GithubPrDetailProps {
  readonly chatId: string;
  readonly number: number;
  readonly onBack: () => void;
}

/** The rail's testid for the per-pull-request view. */
const GITHUB_PR_DETAIL_TESTID = 'github-pr-detail';

/**
 * One pull request: what it changes, whether CI likes it, and what reviewers
 * are still waiting on.
 *
 * Three queries rather than one, because they answer at different speeds —
 * `gh pr view` is a single API call, `gh pr checks` waits on the rollup, and
 * the review threads run a GraphQL document. Merging them would make the panel
 * as slow as its slowest part, and the thing somebody came for (the review
 * comments) is behind the slowest of the three.
 *
 * @example
 * <GithubPrDetail chatId={chatId} number={942} onBack={clearSelection} />
 */
export function GithubPrDetail({ chatId, number, onBack }: GithubPrDetailProps) {
  const { t } = useI18n(githubMessages);
  const queryClient = useQueryClient();
  // One flag for all three reads: the refresh control asks each of them to
  // bypass the API's read cache, and each reads the flag at the moment its own
  // request fires.
  const forceRefresh = useForceRefresh();
  const detailQuery = useQuery(githubPrDetailQueryOptions(chatId, number, forceRefresh.read));
  const checksKey = githubKeys.checks(chatId, number);
  const threadsKey = githubKeys.threads(chatId, number);
  // Checks and threads are observed by their own blocks, which only mount once
  // the detail is ok. Counting them through the client keeps this header from
  // observing — and so fetching — them itself.
  const sectionsFetching =
    useIsFetching({ queryKey: checksKey, exact: true }) +
      useIsFetching({ queryKey: threadsKey, exact: true }) >
    0;
  const refreshing = detailQuery.isFetching || sectionsFetching;
  const cachedAt = detailQuery.data?.state === 'ok' ? detailQuery.data.cachedAt : null;

  const refresh = () =>
    void forceRefresh.trigger(() =>
      Promise.all([
        detailQuery.refetch(),
        queryClient.refetchQueries({ queryKey: checksKey, exact: true }),
        queryClient.refetchQueries({ queryKey: threadsKey, exact: true }),
      ])
    );

  return (
    <div data-testid={GITHUB_PR_DETAIL_TESTID} className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="subtle" size="sm" onClick={onBack} className="-ml-2">
          <ArrowLeft size={ICON_SM} aria-hidden="true" />
          {t.github.panel.back}
        </Button>
        <div className="flex items-center gap-2">
          <GithubStaleness cachedAt={cachedAt} refreshing={refreshing} />
          <GithubRefreshButton onRefresh={refresh} refreshing={refreshing} />
        </div>
      </div>
      <DetailBody
        query={detailQuery}
        chatId={chatId}
        number={number}
        readForce={forceRefresh.read}
      />
    </div>
  );
}

/**
 * Split from the shell so the four-way degradation is a run of early returns
 * rather than nested ternaries inside JSX. The detail query is owned by the
 * shell, which needs it for the header's staleness label and refresh.
 */
function DetailBody({
  query,
  chatId,
  number,
  readForce,
}: {
  readonly query: UseQueryResult<GithubPrDetailResponse, Error>;
  readonly chatId: string;
  readonly number: number;
  readonly readForce: () => boolean;
}) {
  const { t } = useI18n(githubMessages);
  const plural = usePlural();

  if (query.isPending) {
    return <EmptyState icon={<Spinner />} title={t.github.loading} className="min-h-24 py-4" />;
  }
  const loadError = query.isError ? <Callout tone="danger" title={t.github.errors.prs} /> : null;
  if (!query.data) return loadError;
  if (query.data.state !== 'ok') return <GithubNotConnected state={query.data.state} />;

  const { pr } = query.data;

  return (
    <div className="space-y-3">
      {loadError}
      <div className="space-y-1">
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-sm font-semibold text-fg hover:underline"
        >
          {formatMessage(t.github.row.number, { number: String(pr.number) })} {pr.title}
        </a>
        <p className="text-xs text-fg-muted">
          {plural(
            { one: t.github.row.diffStatOne, other: t.github.row.diffStatOther },
            pr.changedFiles,
            {
              additions: String(pr.additions),
              deletions: String(pr.deletions),
              files: String(pr.changedFiles),
            }
          )}
        </p>
        <p className="text-xs text-fg-muted">
          {t.github.mergeState[pr.mergeStateStatus]} · {t.github.mergeable[pr.mergeable]}
        </p>
        <p className="text-xs text-fg-muted">{reviewStatusLabel(pr, t.github)}</p>
      </div>

      {/* Not offered where the machine refuses `gh` writes: the runtime would
          answer the press with a denial, so the control would only ever fail. */}
      {query.data.canMutate ? (
        <MarkReadyAction chatId={chatId} number={number} isDraft={pr.isDraft} />
      ) : null}
      <ChecksBlock chatId={chatId} number={number} readForce={readForce} />
      <ReviewThreadsAction chatId={chatId} number={number} readForce={readForce} />
    </div>
  );
}

function MarkReadyAction({
  chatId,
  number,
  isDraft,
}: {
  readonly chatId: string;
  readonly number: number;
  readonly isDraft: boolean;
}) {
  const { t } = useI18n(githubMessages);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: () => markPullRequestReady({ chatId, number }),
    onSuccess: async (result) => {
      if (result.state !== 'ok') return;
      toast(t.github.markedReady, 'success');
      await queryClient.invalidateQueries({ queryKey: githubKeys.all });
    },
  });

  if (!isDraft) return null;

  // Beside the button and not in a toast, so that the next try takes it away.
  const failure = mutation.isError
    ? githubWriteErrorMessage(mutation.error, 'ready', t.github)
    : // A write can still come back not-connected: the user may have lost
      // GitHub between opening the panel and pressing the button.
      mutation.data && mutation.data.state !== 'ok'
      ? t.github.connection[mutation.data.state]
      : null;

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={mutation.isPending}
        onClick={() => mutation.mutate()}
        className="w-full"
      >
        <CheckCircle2 size={ICON_SM} />
        {t.github.actions.markReady}
      </Button>
      {failure ? <Callout tone="danger" role="alert" title={failure} /> : null}
    </div>
  );
}

/**
 * A failed sub-query of the detail view, with the retry it needs.
 *
 * The section header's refresh button refetches the *list* query behind
 * whichever tab is open, not the three this view runs. The detail header's own
 * refresh re-reads all three from GitHub, but a block that failed on its own
 * should not need it to retry just that one. A `Callout` rather than an
 * `EmptyState` because it sits between two blocks that are already rendering.
 *
 * @example
 * <DetailQueryError label={t.github.errors.checks} onRetry={query.refetch} />
 */
function DetailQueryError({
  label,
  onRetry,
}: {
  readonly label: string;
  readonly onRetry: () => Promise<unknown>;
}) {
  const { t } = useI18n(githubMessages);

  return (
    <Callout
      tone="danger"
      title={label}
      action={
        <Button type="button" variant="secondary" size="sm" onClick={() => void onRetry()}>
          {t.common.retry}
        </Button>
      }
    />
  );
}

/** gh's five buckets, painted the way the rest of the panel paints state. */
const CHECK_TONES: Readonly<Record<GithubCheckBucket, StatusDotTone>> = {
  pass: 'success',
  fail: 'error',
  pending: 'warning',
  skipping: 'neutral',
  cancel: 'neutral',
};

function ChecksBlock({
  chatId,
  number,
  readForce,
}: {
  readonly chatId: string;
  readonly number: number;
  readonly readForce: () => boolean;
}) {
  const { t } = useI18n(githubMessages);
  const query = useQuery(githubPrChecksQueryOptions(chatId, number, readForce));

  // A failed read is not a lost connection, and only the second one is already
  // explained above. `gh pr checks` answers separately from `gh pr view`, so it
  // can rate-limit, lose authorization, or fail in a way this build does not
  // recognize while the detail around it renders fine — and staying silent
  // there is indistinguishable from a pull request that runs no checks.
  const loadError = query.isError ? (
    <DetailQueryError label={t.github.errors.checks} onRetry={query.refetch} />
  ) : null;
  // Silent while loading and on every not-ok state: the detail view above has
  // already explained a lost connection, and a second copy of that explanation
  // in a 360px rail is noise.
  if (query.data?.state !== 'ok') return loadError;
  if (query.data.checks.length === 0) {
    return loadError ?? <p className="text-xs text-fg-muted">{t.github.empty.checks}</p>;
  }

  return (
    <div className="space-y-1">
      {loadError}
      <MicroLabel as="h4">{t.github.panel.checks}</MicroLabel>
      <ul className="space-y-0.5">
        {/* Indexed keys because none of gh's own fields identify a row: `name`
            and `workflow` are both optional and normalized to '', and a matrix
            job repeats the same pair across several runs — so a composite key
            collides on exactly the pull requests with the most checks. */}
        {query.data.checks.map((check, index) => (
          <li
            // eslint-disable-next-line react/no-array-index-key -- Matrix checks can share both name and workflow.
            key={`${index}:${check.workflow}/${check.name}`}
            className="flex items-center gap-1.5"
          >
            <StatusDot tone={CHECK_TONES[check.bucket]} />
            {/* A check with no link is ordinary — gh omits it on a queued run —
                and `href=""` would resolve to this page, so an empty link is
                plain text rather than an anchor that reloads the app. */}
            {check.link ? (
              <a
                href={check.link}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 flex-1 truncate text-xs text-fg hover:underline"
              >
                {check.name}
              </a>
            ) : (
              <span className="min-w-0 flex-1 truncate text-xs text-fg">{check.name}</span>
            )}
            <span className="shrink-0 text-xs text-fg-muted">
              {t.github.checkBucket[check.bucket]}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The action this whole panel exists for: unresolved review comments, formatted
 * as a task and dropped straight into the composer.
 *
 * Through `composer-draft-store` rather than a prop chain — that seam exists
 * precisely so a sibling of the chat surface can fill the composer without
 * threading a setter through `ChatPage`.
 */
function ReviewThreadsAction({
  chatId,
  number,
  readForce,
}: {
  readonly chatId: string;
  readonly number: number;
  readonly readForce: () => boolean;
}) {
  const { t } = useI18n(githubMessages);
  const query = useQuery(githubPrThreadsQueryOptions(chatId, number, readForce));

  // Same reasoning as `ChecksBlock`: this GraphQL read fails independently of
  // the detail above it, and the action this panel exists for silently missing
  // reads as "nothing to address" rather than as a failure.
  const loadError = query.isError ? (
    <DetailQueryError label={t.github.errors.threads} onRetry={query.refetch} />
  ) : null;
  if (query.data?.state !== 'ok') return loadError;

  const task = reviewThreadsToTask(
    query.data.threads,
    `${query.data.repo.nameWithOwner}#${number}`,
    t.github.reviewTask,
    query.data.truncated
  );

  // Empty means every thread is resolved or outdated, which is a different
  // sentence from "this pull request was never reviewed" but reads the same to
  // somebody looking for work to do.
  if (!task) {
    return loadError ?? <p className="text-xs text-fg-muted">{t.github.empty.threads}</p>;
  }

  const send = () => {
    // Appended rather than assigned, the same reasoning as the row menu's
    // paste-reference action: the composer may already hold unsent text, and
    // this task list is something to add to it, not overwrite.
    setComposerDraft(chatId, appendTask(chatId, task));
    requestComposerFocus();
  };

  return (
    <>
      {loadError}
      <Button type="button" variant="secondary" size="sm" onClick={send} className="w-full">
        <MessageSquareQuote size={ICON_SM} />
        {t.github.actions.reviewCommentsToComposer}
      </Button>
    </>
  );
}

/**
 * Reads the draft at call time rather than at render time, the same reasoning
 * `appendReference` in `use-github-quick-actions` uses: the composer may have
 * gained a sentence since this row was painted. A blank line separates the two
 * rather than a space — `task` is itself a heading followed by a numbered
 * list, so joining it onto the end of a sentence would run a paragraph break
 * into the middle of a line.
 */
export function appendTask(chatId: string, task: string): string {
  const current = getComposerDraft(chatId);
  return current ? `${current.replace(/\s+$/, '')}\n\n${task}` : task;
}
