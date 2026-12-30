import type { GithubIssuesResponse, GithubPrsResponse } from '@mangostudio/shared/github';
import { gitWriteScopes } from '@mangostudio/shared/realtime';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { CircleDot, FolderOpen, GitPullRequest, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Tabs } from '@/components/ui/Tabs';
import { useToast } from '@/components/ui/Toast';
import { githubMessages } from '@/features/github/github-i18n';
import { gitMessages } from '@/features/workspace/git-i18n';
import { operationRefusal } from '@/features/workspace/git-refusal-message';
import { invalidateGitScopes } from '@/features/workspace/hooks/use-git-state';
import { detachedCommitOf, KeepCommitsDialog } from '@/features/workspace/KeepCommitsDialog';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_LG, ICON_SM } from '@/lib/icon-sizes';

import { checkoutPullRequest } from '../api';
import { useForceRefresh } from '../hooks/use-force-refresh';
import { useIssueToNewChat } from '../hooks/use-issue-to-new-chat';
import { type GithubPanelPrefs, ISSUE_FILTERS, PR_FILTERS } from '../lib/github-panel-prefs';
import { onGithubCreatePrRequest } from '../lib/github-panel-request';
import { type WriteAccess, writeAccessOf } from '../lib/write-access';
import { githubWriteErrorMessage } from '../lib/write-error-message';
import { githubIssuesQueryOptions, githubPrsQueryOptions } from '../queries';
import { CreatePrForm } from './CreatePrForm';
import { GithubIssueRow } from './GithubIssueRow';
import { GithubListGate } from './GithubListGate';
import { GithubPrDetail } from './GithubPrDetail';
import { GithubPrRow } from './GithubPrRow';
import { GithubSection } from './GithubSection';
import { GithubRefreshButton, GithubStaleness } from './GithubStaleness';

/** The rail's testid for the repository-scoped half of the panel. */
const GITHUB_REPO_TESTID = 'github-repo-section';

/** The two lists this section can show. A tab is UI state, not a server filter. */
type RepoTab = 'prs' | 'issues';

interface GithubRepoSectionProps {
  readonly chatId: string;
  readonly workdir: string | null;
  /** True when the branch has no upstream, so creating a PR must push first. */
  readonly needsPush: boolean;
  readonly branchName: string | null;
  /** True while the git query that fills `branchName` is still in flight. */
  readonly branchLoading: boolean;
  readonly prefs: GithubPanelPrefs;
  readonly onPrefsChange: (prefs: GithubPanelPrefs) => void;
}

/**
 * Everything about the repository the active chat is pointed at.
 *
 * Gated on the workdir *here* rather than in the panel's availability, because
 * the inbox above it is not repo-scoped: a chat with no folder still has a
 * review queue worth showing, and hiding the whole panel to protect this half
 * would hide that too.
 *
 * Only the visible tab's query is enabled. Each list is a live `gh` subprocess
 * on somebody's machine, so fetching the issues nobody is looking at costs a
 * process to fill a list that is not on screen.
 *
 * @example
 * <GithubRepoSection chatId={chatId} workdir={workdir} needsPush={false} branchName="feat/x" prefs={prefs} onPrefsChange={setPrefs} />
 */
export function GithubRepoSection({
  chatId,
  workdir,
  needsPush,
  branchName,
  branchLoading,
  prefs,
  onPrefsChange,
}: GithubRepoSectionProps) {
  const { t } = useI18n(githubMessages);
  const [tab, setTab] = useState<RepoTab>('prs');
  const [selectedPr, setSelectedPr] = useState<number | null>(null);
  // Owned here rather than by `PrsPane`, which owns `creating` itself: a
  // request can arrive while `PrsPane` is not even mounted yet (the tab was
  // on issues), so the flag has to survive the tab switch that mounts it.
  // `PrsPane` clears it once it has opened the form.
  const [pendingCreatePr, setPendingCreatePr] = useState(false);

  useEffect(
    () =>
      onGithubCreatePrRequest(() => {
        setTab('prs');
        setSelectedPr(null);
        setPendingCreatePr(true);
      }),
    []
  );

  const forceRefresh = useForceRefresh();
  const prsQuery = useQuery({
    ...githubPrsQueryOptions(chatId, prefs.prFilter, forceRefresh.read),
    enabled: Boolean(workdir) && tab === 'prs',
  });
  const issuesQuery = useQuery({
    ...githubIssuesQueryOptions(chatId, prefs.issueFilter, forceRefresh.read),
    enabled: Boolean(workdir) && tab === 'issues',
  });
  const activeQuery = tab === 'prs' ? prsQuery : issuesQuery;
  const cachedAt = activeQuery.data?.state === 'ok' ? activeQuery.data.cachedAt : null;

  return (
    <GithubSection
      label={t.github.panel.repo}
      testId={GITHUB_REPO_TESTID}
      collapsed={prefs.repoCollapsed}
      onToggle={() => onPrefsChange({ ...prefs, repoCollapsed: !prefs.repoCollapsed })}
      action={
        workdir ? (
          <>
            <GithubStaleness cachedAt={cachedAt} refreshing={activeQuery.isFetching} />
            <GithubRefreshButton
              onRefresh={() => void forceRefresh.trigger(activeQuery.refetch)}
              refreshing={activeQuery.isFetching}
            />
          </>
        ) : null
      }
    >
      {workdir ? (
        <div className="space-y-3">
          <Tabs
            tabs={[
              { id: 'prs', label: t.github.panel.prs },
              { id: 'issues', label: t.github.panel.issues },
            ]}
            active={tab}
            label={t.github.panel.repo}
            onSelect={(next) => {
              setTab(next);
              // Leaving the pull requests behind leaves the open one too:
              // returning to a detail view you did not ask for is disorienting.
              setSelectedPr(null);
            }}
          />
          {tab === 'prs' ? (
            <PrsPane
              chatId={chatId}
              workdir={workdir}
              branchName={branchName}
              branchLoading={branchLoading}
              needsPush={needsPush}
              selectedPr={selectedPr}
              onSelectPr={setSelectedPr}
              prefs={prefs}
              onPrefsChange={onPrefsChange}
              query={prsQuery}
              openCreateForm={pendingCreatePr}
              onCreateFormOpened={() => setPendingCreatePr(false)}
            />
          ) : (
            <IssuesPane
              chatId={chatId}
              workdir={workdir}
              prefs={prefs}
              onPrefsChange={onPrefsChange}
              query={issuesQuery}
            />
          )}
        </div>
      ) : (
        // The one deterministic empty state on this panel: a chat with no folder
        // bound has no repository, whatever `gh` would otherwise have said.
        <EmptyState
          icon={<FolderOpen size={ICON_LG} />}
          title={t.github.panel.noWorkdir}
          className="min-h-24 py-4"
        />
      )}
    </GithubSection>
  );
}

/** True once a list has answered that the repository cannot be read, so its controls have nothing to act on. */
function isUnavailable(data: { readonly state: string } | undefined): boolean {
  return data !== undefined && data.state !== 'ok';
}

/** The filter row, generic over the two closed filter unions the lists take. */
function FilterBar<T extends string>({
  filters,
  active,
  labels,
  onSelect,
}: {
  readonly filters: readonly T[];
  readonly active: T;
  readonly labels: Readonly<Record<string, string>>;
  readonly onSelect: (filter: T) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1">
      {filters.map((filter) => (
        <Button
          key={filter}
          type="button"
          variant="subtle"
          size="sm"
          aria-pressed={filter === active}
          onClick={() => onSelect(filter)}
          className="text-fg-muted aria-pressed:bg-fill-selected aria-pressed:text-fg"
        >
          {labels[filter]}
        </Button>
      ))}
    </div>
  );
}

function PrsPane({
  chatId,
  workdir,
  branchName,
  branchLoading,
  needsPush,
  selectedPr,
  onSelectPr,
  prefs,
  onPrefsChange,
  query,
  openCreateForm,
  onCreateFormOpened,
}: {
  readonly chatId: string;
  readonly workdir: string;
  readonly branchName: string | null;
  readonly branchLoading: boolean;
  readonly needsPush: boolean;
  readonly selectedPr: number | null;
  readonly onSelectPr: (number: number | null) => void;
  readonly prefs: GithubPanelPrefs;
  readonly onPrefsChange: (prefs: GithubPanelPrefs) => void;
  readonly query: UseQueryResult<GithubPrsResponse, Error>;
  /** True for one render: a `requestGithubCreatePr` reached this pane already mounted. */
  readonly openCreateForm: boolean;
  readonly onCreateFormOpened: () => void;
}) {
  const { t } = useI18n(githubMessages);
  const { t: gitText } = useI18n(gitMessages);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  // Owned here rather than by the section above, so leaving the tab closes the
  // form. What was typed is kept in `unsent-drafts` and is there when it reopens.
  const [creating, setCreating] = useState(false);
  // Read from the list because that is the response the write controls sit
  // under. See `writeAccessOf` for the four answers it can give.
  const writeAccess = writeAccessOf(query);
  // Compared, because the Git state can already know of a newer checkout than the list does.
  const onBaseBranch =
    branchName !== null &&
    query.data?.state === 'ok' &&
    query.data.checkedOutBaseBranch === branchName;

  useEffect(() => {
    if (!openCreateForm) return;
    // A request that arrived before the git query settled can't yet tell a
    // detached checkout from a branch that just hasn't loaded — consuming it
    // here would open nothing and never get another chance. Wait for the
    // query so the outcome below is a real answer, not a guess mid-flight.
    // The list is waited on for the same reason, and an errored list has not
    // answered either: the request stays latched until a refresh brings data.
    if (branchLoading || writeAccess === 'pending' || writeAccess === 'unanswered') return;
    // A detached checkout has no branch, and `gh pr create` needs one —
    // opening the form here would only trade the
    // button's own gate below for a submit that fails with a generic error.
    // The same goes for the branch that pull requests merge into.
    if (branchName && !onBaseBranch && writeAccess === 'allowed') setCreating(true);
    onCreateFormOpened();
  }, [openCreateForm, onCreateFormOpened, branchName, branchLoading, onBaseBranch, writeAccess]);

  // A checkout refused because it would leave commits that no branch has.
  const [losingCheckout, setLosingCheckout] = useState<{ number: number; commit: string } | null>(
    null
  );
  const checkout = useMutation({
    mutationFn: (input: { number: number; abandonCommit?: string }) =>
      checkoutPullRequest({ chatId, ...input }),
    onSuccess: async (result) => {
      if (result.state !== 'ok') {
        toast(t.github.connection[result.state], 'error');
        return;
      }
      // The branch just changed under the chat, so every branch-scoped read —
      // the Git panel's state included — is now answering about the old ref.
      // `gh pr checkout` fetches a ref and switches onto it, which is what
      // `checkoutRemote` already describes, so it reuses that scope list rather
      // than declaring a parallel one that would drift from it. That scope
      // list includes `github`, which `invalidateGitScopes` already resolves
      // to `githubKeys.all` too, so this needs no separate call of its own.
      await invalidateGitScopes(queryClient, chatId, gitWriteScopes.checkoutRemote);
    },
    onError: async (error, { number }) => {
      const commit = detachedCommitOf(error);
      if (commit) {
        setLosingCheckout({ number, commit });
        return;
      }
      toast(
        operationRefusal(error, gitText.git.operation.switchRefused) ??
          githubWriteErrorMessage(error, 'checkout', t.github),
        'error'
      );
      // A checkout can fail after it switched branches: the local copy of the
      // branch has diverged, or only reading the pull request back failed.
      await invalidateGitScopes(queryClient, chatId, gitWriteScopes.checkoutRemote);
    },
  });

  if (selectedPr !== null) {
    return <GithubPrDetail chatId={chatId} number={selectedPr} onBack={() => onSelectPr(null)} />;
  }

  return (
    <div className="space-y-2">
      {/* Nothing here can work while the list says the repository is
          unavailable (no `gh`, no remote), so the filters and the create button
          stay out of the way rather than sitting live above a refusal. */}
      {isUnavailable(query.data) ? null : (
        <>
          <FilterBar
            filters={PR_FILTERS}
            active={prefs.prFilter}
            labels={t.github.prFilter}
            onSelect={(prFilter) => onPrefsChange({ ...prefs, prFilter })}
          />
          <CreatePrControl
            chatId={chatId}
            workdir={workdir}
            writeAccess={writeAccess}
            creating={creating}
            onCreatingChange={setCreating}
            needsPush={needsPush}
            branchName={branchName}
            onBaseBranch={onBaseBranch}
          />
        </>
      )}
      <GithubListGate
        query={query}
        errorLabel={t.github.errors.prs}
        emptyLabel={t.github.empty.prs}
        emptyIcon={<GitPullRequest size={ICON_LG} />}
      >
        {(payload) =>
          payload.prs.map((pr) => (
            <GithubPrRow
              key={pr.number}
              chatId={chatId}
              nameWithOwner={payload.repo.nameWithOwner}
              pr={pr}
              onOpen={onSelectPr}
              onCheckout={(number) => checkout.mutate({ number })}
              canMutate={payload.canMutate}
            />
          ))
        }
      </GithubListGate>
      {losingCheckout ? (
        <KeepCommitsDialog
          chatId={chatId}
          commit={losingCheckout.commit}
          onContinue={(abandonCommit) => {
            setLosingCheckout(null);
            checkout.mutate({
              number: losingCheckout.number,
              ...(abandonCommit && { abandonCommit }),
            });
          }}
          onCancel={() => setLosingCheckout(null)}
        />
      ) : null}
    </div>
  );
}

/**
 * The create-pull-request affordance under the pull request filters: the
 * button, the open form, or the sentence that says why neither is offered.
 *
 * Split out so the outcomes are a run of early returns instead of a nested
 * ternary:
 *  - the machine refuses `gh` writes: one quiet line saying so;
 *  - a form is open: the form, also while the list of another filter loads,
 *    because it holds the typed title and body;
 *  - the list is still loading: nothing, because whether this machine may write
 *    is not known yet and a button that vanishes a moment later is worse than
 *    none;
 *  - the list failed: the button stays. A failed read says nothing about
 *    consent, so it is not taken for a refusal; the list's own error is
 *    already on screen, and the runtime still decides the press;
 *  - the branch is the one pull requests merge into: what to do instead;
 *  - otherwise the button, or the no-branch explanation.
 */
function CreatePrControl({
  chatId,
  workdir,
  writeAccess,
  creating,
  onCreatingChange,
  needsPush,
  branchName,
  onBaseBranch,
}: {
  readonly chatId: string;
  readonly workdir: string;
  readonly writeAccess: WriteAccess;
  readonly creating: boolean;
  readonly onCreatingChange: (creating: boolean) => void;
  readonly needsPush: boolean;
  readonly branchName: string | null;
  readonly onBaseBranch: boolean;
}) {
  const { t } = useI18n(githubMessages);

  if (writeAccess === 'refused') {
    return <p className="text-xs text-fg-muted">{t.github.createPr.readOnly}</p>;
  }
  if (creating) {
    return (
      <CreatePrForm
        chatId={chatId}
        draftKey={`pull-request:${chatId}:${workdir}:${branchName}`}
        needsPush={needsPush}
        defaultTitle={branchName ?? ''}
        onDone={() => onCreatingChange(false)}
      />
    );
  }
  if (writeAccess === 'pending') return null;
  if (branchName && onBaseBranch) {
    return (
      <p className="text-xs text-fg-muted">
        {formatMessage(t.github.createPr.onBaseBranch, { branch: branchName })}
      </p>
    );
  }
  if (branchName) {
    return (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => onCreatingChange(true)}
        className="w-full"
      >
        <Plus size={ICON_SM} />
        {t.github.actions.createPr}
      </Button>
    );
  }
  // A detached HEAD has no branch for `gh pr create` to push, and the command fails with a
  // generic server error rather than explaining why — so this state is caught
  // here instead.
  return <p className="text-xs text-fg-muted">{t.github.createPr.noBranch}</p>;
}

function IssuesPane({
  chatId,
  workdir,
  prefs,
  onPrefsChange,
  query,
}: {
  readonly chatId: string;
  readonly workdir: string;
  readonly prefs: GithubPanelPrefs;
  readonly onPrefsChange: (prefs: GithubPanelPrefs) => void;
  readonly query: UseQueryResult<GithubIssuesResponse, Error>;
}) {
  const { t } = useI18n(githubMessages);
  const startChat = useIssueToNewChat(chatId, workdir);

  return (
    <div className="space-y-2">
      {isUnavailable(query.data) ? null : (
        <FilterBar
          filters={ISSUE_FILTERS}
          active={prefs.issueFilter}
          labels={t.github.issueFilter}
          onSelect={(issueFilter) => onPrefsChange({ ...prefs, issueFilter })}
        />
      )}
      <GithubListGate
        query={query}
        errorLabel={t.github.errors.issues}
        emptyLabel={t.github.empty.issues}
        emptyIcon={<CircleDot size={ICON_LG} />}
      >
        {(payload) =>
          payload.issues.map((issue) => (
            <GithubIssueRow
              key={issue.number}
              chatId={chatId}
              nameWithOwner={payload.repo.nameWithOwner}
              issue={issue}
              onStartChat={(target) => void startChat(target)}
            />
          ))
        }
      </GithubListGate>
    </div>
  );
}
