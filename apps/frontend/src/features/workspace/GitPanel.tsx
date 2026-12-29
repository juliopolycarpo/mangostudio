import { ERROR_CODES } from '@mangostudio/shared/errors';
import type {
  GitFileChange,
  GitFileStatus,
  GitRepoState,
  GitStatus,
} from '@mangostudio/shared/git';
import type { GithubContext } from '@mangostudio/shared/github';
import type { Messages } from '@mangostudio/shared/i18n';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Archive,
  Check,
  Eraser,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitMerge,
  History,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/Menu';
import { Spinner } from '@/components/ui/Spinner';
import { Tabs } from '@/components/ui/Tabs';
import { useToast } from '@/components/ui/Toast';
import { ExternalReviewAction } from '@/features/external-agents/ExternalReviewAction';
import { gitMessages } from '@/features/workspace/git-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_LG, ICON_MD, ICON_SM } from '@/lib/icon-sizes';
import { ApiError, cn, resolveApiErrorMessage } from '@/lib/utils';

import { BranchControl } from './BranchControl';
import { BranchPrChip } from './BranchPrChip';
import { CommitForm } from './CommitForm';
import { DialogPathList } from './components/DialogBlocks';
import { FilePathLabel } from './components/FilePathLabel';
import { GroupHeading } from './components/GroupHeading';
import { IconButton } from './components/IconButton';
import { RowList } from './components/RowList';
import type { DiffSelection } from './DiffViewer';
import { readGitPanelPrefs, writeGitPanelPrefs } from './git-panel-prefs';
import {
  type GitDiscardSelection,
  invalidateAllGitScopes,
  useDiscardPaths,
  useGitRealtimeInvalidation,
  useGitState,
  useInitRepo,
  useReadGitAgainOnOpen,
  useStagePaths,
  useUnstagePaths,
} from './hooks/use-git-state';
import { useGithubContext } from './hooks/use-github-context';
import { LazyDiffViewer } from './LazyDiffViewer';
import { mergeNeedsCommit, OperationNotice } from './OperationNotice';
import { RailPanelActions } from './rail/RailPanel';
import { RemoteActions } from './RemoteActions';
import { RepositoryHistory } from './RepositoryHistory';
import { shortHash } from './short-hash';
import { StashSheet } from './StashSheet';
import { type AmendMode, useAmendMode } from './use-amend-mode';
import { useRemoteFailure } from './use-remote-failure';
import { WorktreeSection } from './WorktreeSection';

interface GitPanelProps {
  readonly chatId: string;
}

interface StatusPresentation {
  readonly glyph: string;
  readonly labelKey: keyof Messages['git']['status'];
  readonly color: string;
}

const STATUS_PRESENTATION: Readonly<Record<GitFileStatus, StatusPresentation>> = {
  modified: { glyph: 'M', labelKey: 'modified', color: 'text-warning' },
  added: { glyph: 'A', labelKey: 'added', color: 'text-success' },
  deleted: { glyph: 'D', labelKey: 'deleted', color: 'text-danger' },
  renamed: { glyph: 'R', labelKey: 'renamed', color: 'text-info' },
  copied: { glyph: 'C', labelKey: 'copied', color: 'text-info' },
  untracked: { glyph: '?', labelKey: 'untracked', color: 'text-fg-muted' },
  conflicted: { glyph: '!', labelKey: 'conflicted', color: 'text-danger' },
  'type-changed': { glyph: 'T', labelKey: 'typeChanged', color: 'text-warning' },
};

export function GitPanel({ chatId }: GitPanelProps) {
  const { t } = useI18n(gitMessages);
  const labels = t.git;
  useGitRealtimeInvalidation(chatId);
  const stateQuery = useGitState(chatId);
  const githubQuery = useGithubContext(chatId, stateQuery.data);
  const initMutation = useInitRepo(chatId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [stashOpen, setStashOpen] = useState(false);
  const [prefs, setPrefs] = useState(readGitPanelPrefs);
  const amend = useAmendMode(chatId);
  const isRepo = stateQuery.data?.state === 'repo';
  // An amend would replace the commit before the one being applied.
  const replaying =
    stateQuery.data?.state === 'repo' && stateQuery.data.status.operation?.replaying === true;
  // After the queries above, so their first read is under way and is joined.
  useReadGitAgainOnOpen(chatId);
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const isFetching = refreshing || stateQuery.isFetching || githubQuery.isFetching;

  // Everything the panel shows: an open history or diff and the branch list too.
  const [refreshes, setRefreshes] = useState(0);
  const refresh = async () => {
    setRefreshes((count) => count + 1);
    setRefreshing(true);
    try {
      await invalidateAllGitScopes(queryClient, chatId);
    } finally {
      setRefreshing(false);
    }
  };

  const togglePrune = () => {
    const next = { ...prefs, pruneOnFetch: !prefs.pruneOnFetch };
    setPrefs(next);
    writeGitPanelPrefs(next);
  };

  return (
    <section aria-label={labels.title} className="flex h-full min-h-0 flex-col">
      {/*
        Refresh and the overflow menu live in the rail's own header, beside the
        collapse chevron. The repository's name used to sit in a bar of its own
        here to hold them; the header already says which folder and branch the
        chat is in, so the bar was a row of chrome for two buttons.
      */}
      <RailPanelActions>
        <IconButton
          label={labels.refresh}
          onClick={() => void refresh()}
          disabled={isFetching}
          busy={isFetching}
        >
          <RefreshCw size={ICON_SM} className={isFetching ? 'animate-spin' : undefined} />
        </IconButton>
        <Menu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          trigger={(triggerProps) => (
            <IconButton label={labels.menu.open} {...triggerProps}>
              <MoreHorizontal size={ICON_SM} />
            </IconButton>
          )}
        >
          {/*
            Actions first, then the one preference, below a separator: the
            check on a toggle reads as "on", and beside an action it read as
            "done". Amend is here as well as under the commit button because a
            clean tree draws no commit form, and rewording HEAD needs no changes.
          */}
          <MenuItem
            icon={<Archive size={ICON_MD} />}
            disabled={!isRepo}
            onSelect={() => {
              setMenuOpen(false);
              setStashOpen(true);
            }}
          >
            {labels.menu.stash}
          </MenuItem>
          <MenuItem
            icon={<History size={ICON_MD} />}
            disabled={!isRepo || amend.active || replaying}
            onSelect={() => {
              setMenuOpen(false);
              amend.request();
            }}
          >
            {labels.menu.amend}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon={<GitBranch size={ICON_MD} />}
            checked={prefs.pruneOnFetch}
            onSelect={togglePrune}
          >
            {labels.menu.prune}
          </MenuItem>
        </Menu>
      </RailPanelActions>

      {/*
        No live region here: the file list re-renders on every refetch, and
        announcing it would interrupt the user. The panel is a labelled region
        that screen-reader users navigate to when they want it.
      */}
      <div className="app-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {/* Beside the content, never instead of it: a refetch that fails would
            otherwise unmount the commit form and lose the typed message. */}
        {stateQuery.error ? (
          <Callout
            tone="danger"
            title={labels.loadError}
            action={
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void stateQuery.refetch()}
              >
                {t.common.retry}
              </Button>
            }
          />
        ) : null}
        <GitPanelContent
          chatId={chatId}
          state={stateQuery.data}
          loading={stateQuery.isLoading}
          githubContext={githubQuery.data}
          readAt={stateQuery.dataUpdatedAt}
          refreshes={refreshes}
          amend={amend}
          initPending={initMutation.isPending}
          initError={initMutation.error}
          onInitialize={() => initMutation.mutate()}
        />
      </div>

      {stashOpen && isRepo ? (
        <StashSheet chatId={chatId} onClose={() => setStashOpen(false)} />
      ) : null}
      {amend.dialog}
    </section>
  );
}

interface GitPanelContentProps {
  readonly chatId: string;
  readonly state: GitRepoState | undefined;
  readonly loading: boolean;
  readonly githubContext: GithubContext | undefined;
  readonly readAt: number;
  readonly refreshes: number;
  readonly amend: AmendMode;
  readonly initPending: boolean;
  readonly initError: Error | null;
  readonly onInitialize: () => void;
}

function GitPanelContent({
  chatId,
  state,
  loading,
  githubContext,
  readAt,
  refreshes,
  amend,
  initPending,
  initError,
  onInitialize,
}: GitPanelContentProps) {
  const { t } = useI18n(gitMessages);
  const labels = t.git;

  if (loading) return <EmptyState icon={<Spinner />} title={labels.loading} />;
  if (!state) return null;

  switch (state.state) {
    case 'git-unavailable':
      return (
        <EmptyState
          icon={<AlertTriangle size={ICON_LG} />}
          title={labels.unavailableTitle}
          hint={labels.unavailableHint}
          tone="warning"
        />
      );
    case 'no-workdir':
      return <EmptyState icon={<FolderGit2 size={ICON_LG} />} title={labels.noWorkdir} />;
    case 'not-a-repo':
      return (
        <EmptyState
          icon={<FolderGit2 size={ICON_LG} />}
          title={labels.noRepositoryTitle}
          hint={labels.noRepositoryHint}
          action={
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onInitialize}
                loading={initPending}
                disabled={initPending}
              >
                {initPending ? labels.initializing : labels.initialize}
              </Button>
              {initError ? <p className="text-xs text-danger">{labels.initializeFailed}</p> : null}
            </>
          }
        />
      );
    case 'repo':
      return (
        // Keyed by chat so the view tab and the open diff reset with the repository.
        <RepositoryStatus
          key={chatId}
          chatId={chatId}
          repositoryRoot={state.root}
          status={state.status}
          githubContext={githubContext}
          readAt={readAt}
          refreshes={refreshes}
          amend={amend}
        />
      );
  }
}

function RepositoryStatus({
  chatId,
  repositoryRoot,
  status,
  githubContext,
  readAt,
  refreshes,
  amend,
}: {
  readonly chatId: string;
  readonly repositoryRoot: string;
  readonly status: GitStatus;
  readonly githubContext: GithubContext | undefined;
  readonly readAt: number;
  readonly refreshes: number;
  readonly amend: AmendMode;
}) {
  const { t } = useI18n(gitMessages);
  const { toast } = useToast();
  const labels = t.git;
  const stageMutation = useStagePaths(chatId);
  const unstageMutation = useUnstagePaths(chatId);
  const discardMutation = useDiscardPaths(chatId);
  const [view, setView] = useState<'changes' | 'history'>('changes');
  const [diffSelection, setDiffSelection] = useState<DiffSelection | null>(null);
  // A bulk discard over the merged group needs one call per mode, so the
  // pending request is a list even when the user picked a single file.
  const [discardRequest, setDiscardRequest] = useState<GitDiscardSelection[] | null>(null);
  // Conflicted files the hub did not stage because of the markers still in them.
  const [markedStage, setMarkedStage] = useState<{
    requested: string[];
    marked: string[];
  } | null>(null);
  // Shared so the recovery banner appears whether the push came from the branch
  // row or from a commit chain.
  const [remoteFailure, setRemoteFailure] = useRemoteFailure(status.branch, readAt, refreshes);
  const openDiff = ({ path, oldPath }: GitFileChange, staged?: boolean) =>
    setDiffSelection({
      path,
      // Spread, so an ordinary file sends no `oldPath` at all.
      ...(oldPath ? { oldPath } : {}),
      ...(staged === true ? { staged } : {}),
      title: formatMessage(labels.diff.view, { path }),
    });
  const branchName = status.branch.name
    ? status.branch.name
    : formatMessage(labels.detachedAt, {
        commit: status.branch.detachedAt ? shortHash(status.branch.detachedAt) : 'HEAD',
      });
  const upstream = status.branch.upstream;
  const { upstreamGone, pushTarget } = status.branch;
  const trackingText = upstreamGone ? labels.pushTarget.upstreamGone : labels.branch.tracking;
  const [trackingBefore, trackingAfter = ''] = trackingText.split('{upstream}');

  // Amend entered from the panel menu while History is showing brings the form
  // it fills into view. Adjusted during render, on the change itself, so a
  // later visit to History while amending stays where the person put it.
  const [amendShown, setAmendShown] = useState(amend.active);
  if (amend.active !== amendShown) {
    setAmendShown(amend.active);
    if (amend.active && view === 'history') {
      setView('changes');
      setDiffSelection(null);
    }
  }

  const mutatePaths = async (action: 'stage' | 'unstage', paths: string[]) => {
    try {
      if (action === 'stage') await stageMutation.mutateAsync({ paths });
      else await unstageMutation.mutateAsync({ paths });
    } catch (error) {
      if (error instanceof ApiError && error.code === ERROR_CODES.CONFLICT_MARKERS) {
        const marked = error.details?.paths?.split('\n').filter(Boolean) ?? [];
        setMarkedStage({ requested: paths, marked });
        return;
      }
      toast(resolveApiErrorMessage(error, labels.actions.failed), 'error');
    }
  };

  const stageWithMarkers = async () => {
    if (!markedStage) return;
    try {
      await stageMutation.mutateAsync({ paths: markedStage.requested, withConflictMarkers: true });
      setMarkedStage(null);
    } catch (error) {
      toast(resolveApiErrorMessage(error, labels.actions.failed), 'error');
    }
  };

  const confirmDiscard = async () => {
    if (!discardRequest) return;
    try {
      // Sequential: the two modes touch the same worktree, and a failed delete
      // must not be masked by a restore that ran beside it.
      for (const selection of discardRequest) {
        await discardMutation.mutateAsync(selection);
      }
      toast(discardSuccessLabel(discardRequest, labels.discard), 'success');
      setDiscardRequest(null);
    } catch (error) {
      toast(resolveApiErrorMessage(error, labels.actions.failed), 'error');
    }
  };

  const changes = [...status.unstaged, ...status.untracked];
  const awaitsMergeCommit = mergeNeedsCommit(status);
  // While a rebase or `git am` applies a commit, only `--continue` may make it.
  const commitsElsewhere = status.operation?.replaying === true;
  // Staging a conflicted file marks it as resolved: a step of its own, not part of a commit.
  const canStageAll = changes.some(canStage) && status.conflicted.length === 0;
  const anyPending =
    stageMutation.isPending || unstageMutation.isPending || discardMutation.isPending;
  const discardText = discardRequest ? discardCopy(discardRequest, labels.discard) : null;
  const viewTabs = (['changes', 'history'] as const).map((id) => ({
    id,
    label: labels.navigation[id],
  }));

  return (
    <div className="space-y-4">
      <section aria-label={branchName} className="relative z-20 flex flex-wrap items-center gap-1">
        <div className="min-w-0 flex-1">
          <BranchControl chatId={chatId} branch={status.branch} detachedLabel={branchName} />
        </div>
        <RemoteActions
          chatId={chatId}
          branch={status.branch}
          failure={remoteFailure}
          onFailureChange={setRemoteFailure}
        />
        {/*
          The trigger above truncates a long branch name, and this line used to
          repeat it in full as `origin/<branch>`. When the upstream is the same
          branch on its remote, the remote is all that is new; the full ref is
          shown only when it names something else, and is always a hover away.
        */}
        {upstream ? (
          <p className="w-full min-w-0 truncate pl-8 text-micro text-fg-subtle" title={upstream}>
            {trackingBefore}
            <span className="font-mono">
              {upstreamGone ? upstream : upstreamLabel(upstream, status.branch.name)}
            </span>
            {trackingAfter}
          </p>
        ) : null}
        {pushTarget ? (
          <p
            className="w-full min-w-0 truncate pl-8 text-micro text-fg-subtle"
            title={pushTarget.remote}
          >
            {formatMessage(labels.pushTarget.destination, { remote: pushTarget.remote })}
          </p>
        ) : null}
      </section>

      {/* Above both views, and before the commit form it changes the meaning of. */}
      <OperationNotice status={status} />

      <Tabs
        tabs={viewTabs}
        active={view}
        onSelect={(next) => {
          setView(next);
          setDiffSelection(null);
        }}
      />

      {view === 'history' ? (
        diffSelection ? (
          <LazyDiffViewer
            chatId={chatId}
            selection={diffSelection}
            onClose={() => setDiffSelection(null)}
          />
        ) : (
          <RepositoryHistory chatId={chatId} onOpenDiff={setDiffSelection} />
        )
      ) : (
        // CommitForm stays mounted while a diff is open, so reading one does not
        // drop its overwrite question or a generation in flight.
        // A clean tree has nothing to commit, so it draws no form: an empty
        // summary and a dead "Commit changes" above "Working tree clean" read as
        // an invitation. Amending needs no changes, so amend mode brings it back, and
        // so does a merge that changed nothing but still needs its commit.
        <>
          {/*
            Above the commit form, because reviewing comes before committing —
            and nowhere near the composer's permissions dropdown, whose
            "Auto-review" option means something else entirely.
          */}
          <ExternalReviewAction chatId={chatId} hasChanges={!status.clean} />
          {commitsElsewhere || (status.clean && !amend.active && !awaitsMergeCommit) ? null : (
            <CommitForm
              chatId={chatId}
              repositoryRoot={repositoryRoot}
              branch={status.branch}
              hasChanges={!status.clean}
              hasStagedChanges={status.staged.length > 0 || awaitsMergeCommit}
              canStageAll={canStageAll}
              amend={amend.active}
              onEnterAmend={amend.request}
              onExitAmend={amend.exit}
              onRemoteFailure={setRemoteFailure}
            />
          )}
          {diffSelection ? (
            <LazyDiffViewer
              chatId={chatId}
              selection={diffSelection}
              onClose={() => setDiffSelection(null)}
            />
          ) : awaitsMergeCommit && status.clean ? (
            <EmptyState
              icon={<GitMerge size={ICON_LG} />}
              title={labels.mergePendingTitle}
              hint={labels.mergePendingHint}
              tone="warning"
            />
          ) : status.clean ? (
            // The region's own message, top-anchored like the terminal rail's
            // empty state, unless the amend form sits above it.
            <EmptyState
              icon={<Check size={ICON_LG} />}
              title={labels.cleanTitle}
              hint={labels.cleanHint}
              tone="success"
              className={amend.active ? undefined : 'justify-start pt-12'}
            />
          ) : (
            <div className="space-y-4">
              {status.conflicted.length > 0 ? (
                <Callout tone="danger">{labels.conflicts.hint}</Callout>
              ) : null}
              {awaitsMergeCommit ? (
                <Callout tone="warning" title={labels.mergePendingTitle}>
                  {labels.mergePendingChangesHint}
                </Callout>
              ) : null}
              <ChangeGroup
                title={labels.groups.conflicted}
                changes={status.conflicted}
                action="stage"
                pending={anyPending}
                onAction={(paths) => void mutatePaths('stage', paths)}
                onDiff={openDiff}
              />
              <ChangeGroup
                title={labels.groups.changes}
                changes={changes}
                action="stage"
                pending={anyPending}
                onAction={(paths) => void mutatePaths('stage', paths)}
                onDiscard={setDiscardRequest}
                onDiff={openDiff}
              />
              <ChangeGroup
                title={labels.groups.staged}
                changes={status.staged}
                action="unstage"
                pending={anyPending}
                onAction={(paths) => void mutatePaths('unstage', paths)}
                onDiff={(change) => openDiff(change, true)}
              />
            </div>
          )}
        </>
      )}

      <WorktreeSection chatId={chatId} />

      <BranchPrChip chatId={chatId} context={githubContext} />

      {markedStage ? (
        <ConfirmDialog
          title={labels.conflicts.markersTitle}
          description={labels.conflicts.markersHint}
          confirmLabel={labels.conflicts.markersConfirm}
          cancelLabel={labels.conflicts.markersCancel}
          isPending={stageMutation.isPending}
          onConfirm={() => void stageWithMarkers()}
          onCancel={() => setMarkedStage(null)}
        >
          <DialogPathList paths={markedStage.marked} />
        </ConfirmDialog>
      ) : null}

      {discardRequest && discardText ? (
        <ConfirmDialog
          title={discardText.title}
          description={discardText.hint}
          confirmLabel={discardText.confirm}
          cancelLabel={labels.discard.cancel}
          isPending={discardMutation.isPending}
          onConfirm={() => void confirmDiscard()}
          onCancel={() => setDiscardRequest(null)}
        >
          <DialogPathList paths={discardRequest.flatMap((selection) => selection.paths)} />
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

/**
 * The upstream as the line under the branch names it: just the remote when it
 * tracks the branch of the same name there (`origin` for `origin/<branch>`),
 * the full ref when it tracks anything else.
 */
function upstreamLabel(upstream: string, branch: string | null): string {
  if (branch && upstream.endsWith(`/${branch}`) && upstream.length > branch.length + 1) {
    return upstream.slice(0, -(branch.length + 1));
  }
  return upstream;
}

type DiscardLabels = Messages['git']['discard'];

function discardModes(selections: readonly GitDiscardSelection[]) {
  return {
    tracked: selections.some((selection) => selection.mode === 'tracked'),
    untracked: selections.some((selection) => selection.mode === 'untracked'),
  };
}

/** Deleting untracked files is not undoable, so a mixed discard must say so. */
function discardCopy(selections: readonly GitDiscardSelection[], labels: DiscardLabels) {
  const modes = discardModes(selections);
  if (modes.tracked && modes.untracked) {
    return { title: labels.mixedTitle, hint: labels.mixedHint, confirm: labels.confirmMixed };
  }
  if (modes.untracked) {
    return { title: labels.deleteTitle, hint: labels.deleteHint, confirm: labels.confirmDelete };
  }
  return { title: labels.restoreTitle, hint: labels.restoreHint, confirm: labels.confirmRestore };
}

function discardSuccessLabel(
  selections: readonly GitDiscardSelection[],
  labels: DiscardLabels
): string {
  const modes = discardModes(selections);
  if (modes.tracked && modes.untracked) return labels.mixedDone;
  return modes.untracked ? labels.deleted : labels.restored;
}

function discardModeFor(change: GitFileChange): GitDiscardSelection['mode'] {
  return change.status === 'untracked' ? 'untracked' : 'tracked';
}

/** Files changed inside a submodule are staged there: this repository only records its commit. */
function canStage(change: GitFileChange): boolean {
  return change.submodule !== 'own-changes';
}

/** Splits a mixed group into the one call per mode the discard contract takes. Git leaves
 * a submodule's checkout alone, so one that changed is not among them. */
function splitDiscardSelections(changes: readonly GitFileChange[]): GitDiscardSelection[] {
  const selections: GitDiscardSelection[] = [];
  for (const mode of ['tracked', 'untracked'] as const) {
    const paths = changePaths(
      changes.filter((change) => !change.submodule && discardModeFor(change) === mode)
    );
    if (paths.length > 0) selections.push({ paths, mode });
  }
  return selections;
}

function ChangeGroup({
  title,
  changes,
  action,
  pending,
  onAction,
  onDiscard,
  onDiff,
}: {
  readonly title: string;
  readonly changes: readonly GitFileChange[];
  readonly action: 'stage' | 'unstage';
  readonly pending: boolean;
  readonly onAction: (paths: string[]) => void;
  readonly onDiscard?: (selections: GitDiscardSelection[]) => void;
  readonly onDiff: (change: GitFileChange) => void;
}) {
  const { t } = useI18n(gitMessages);
  const [menuOpen, setMenuOpen] = useState(false);
  if (changes.length === 0) return null;

  const allLabel =
    action === 'stage'
      ? formatMessage(t.git.actions.stageAll, { group: title })
      : formatMessage(t.git.actions.unstageAll, { group: title });
  const selections = onDiscard ? splitDiscardSelections(changes) : [];
  // "Everything" only means something once the group holds both kinds; with one
  // kind it would repeat the item above it.
  const mixed = selections.length > 1;
  const actionable = action === 'stage' ? changes.filter(canStage) : changes;

  return (
    <section>
      <GroupHeading title={title} count={changes.length}>
        {/*
          The bulk discard lives in this menu and not beside the stage button: a
          bare counter-clockwise arrow reads as "refresh" at rest and sat one
          28px target from "+", the control a person reaches for most. The
          destructive items come last, as every menu in the app orders them.
          Each carries the glyph its row action wears (a file's restore arrow,
          its trash can), so a menu of three red items is scanned by shape.
        */}
        {selections.length > 0 ? (
          <Menu
            open={menuOpen}
            onOpenChange={setMenuOpen}
            trigger={(triggerProps) => (
              <IconButton
                label={formatMessage(t.git.actions.groupMenu, { group: title })}
                disabled={pending}
                {...triggerProps}
              >
                <MoreHorizontal size={ICON_SM} />
              </IconButton>
            )}
          >
            {selections.map((selection) => (
              <MenuItem
                key={selection.mode}
                tone="danger"
                icon={
                  selection.mode === 'untracked' ? (
                    <Trash2 size={ICON_MD} />
                  ) : (
                    <RotateCcw size={ICON_MD} />
                  )
                }
                onSelect={() => {
                  setMenuOpen(false);
                  onDiscard?.([selection]);
                }}
              >
                {selection.mode === 'untracked'
                  ? t.git.discard.deleteAllButton
                  : t.git.discard.restoreAllButton}
              </MenuItem>
            ))}
            {mixed ? (
              <>
                <MenuSeparator />
                <MenuItem
                  tone="danger"
                  icon={<Eraser size={ICON_MD} />}
                  onSelect={() => {
                    setMenuOpen(false);
                    onDiscard?.(selections);
                  }}
                >
                  {formatMessage(t.git.discard.discardAll, { group: title })}
                </MenuItem>
              </>
            ) : null}
          </Menu>
        ) : null}
        {actionable.length > 0 ? (
          <IconButton
            label={allLabel}
            disabled={pending}
            onClick={() => onAction(changePaths(actionable))}
          >
            {action === 'stage' ? <Plus size={ICON_SM} /> : <Minus size={ICON_SM} />}
          </IconButton>
        ) : null}
      </GroupHeading>
      <RowList>
        {changes.map((change) => (
          <FileChangeRow
            key={`${change.status}:${change.oldPath ?? ''}:${change.path}`}
            change={change}
            action={action}
            pending={pending}
            onAction={canStage(change) ? () => onAction(changePaths([change])) : undefined}
            onDiscard={
              onDiscard && !change.submodule
                ? () => onDiscard([{ paths: changePaths([change]), mode: discardModeFor(change) }])
                : undefined
            }
            onDiff={() => onDiff(change)}
          />
        ))}
      </RowList>
    </section>
  );
}

function FileChangeRow({
  change,
  action,
  pending,
  onAction,
  onDiscard,
  onDiff,
}: {
  readonly change: GitFileChange;
  readonly action: 'stage' | 'unstage';
  readonly pending: boolean;
  readonly onAction?: () => void;
  readonly onDiscard?: () => void;
  readonly onDiff: () => void;
}) {
  const { t } = useI18n(gitMessages);
  const presentation = STATUS_PRESENTATION[change.status];
  const statusLabel = t.git.status[presentation.labelKey];
  const actionLabel = formatMessage(
    action === 'stage' ? t.git.actions.stage : t.git.actions.unstage,
    { path: change.path }
  );
  const untracked = discardModeFor(change) === 'untracked';
  const discardLabel = formatMessage(
    untracked ? t.git.discard.deletePath : t.git.discard.restorePath,
    { path: change.path }
  );
  return (
    <li className="group flex min-h-8 min-w-0 items-center gap-2 px-3 py-0.5 transition-colors hover:bg-fill-hover">
      <span
        className={cn('w-4 shrink-0 text-center font-mono text-xs font-medium', presentation.color)}
        title={statusLabel}
        aria-hidden="true"
      >
        {presentation.glyph}
      </span>
      <span className="sr-only">{statusLabel}</span>
      <FileCode2 size={ICON_SM} className="shrink-0 text-fg-muted" />
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={onDiff}
          aria-label={formatMessage(t.git.actions.viewDiff, { path: change.path })}
          className="flex w-full min-w-0 cursor-pointer items-center text-left"
        >
          <FilePathLabel path={change.path} oldPath={change.oldPath} className="flex-1" />
        </button>
        {/* Why the row lacks an action that the others have. */}
        {change.submodule ? (
          <p className="text-micro text-fg-muted">
            {change.submodule === 'own-changes'
              ? t.git.submodule.ownChanges
              : t.git.submodule.newCommits}
          </p>
        ) : null}
      </div>
      {/*
        The row actions take no room until they are wanted, so the file name —
        what this list is scanned for — keeps the width instead of ending in an
        ellipsis after a dozen characters, and the destructive discard is not
        parked a gap away from stage on every row. Shown on hover and, because
        the diff button is tabbable, on focus-within: that is what keeps them
        reachable from the keyboard. A coarse pointer has no hover, so they
        stay up there (the same swap the sidebar's chat rows make).
      */}
      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex pointer-coarse:flex">
        {onDiscard ? (
          <IconButton label={discardLabel} tone="danger" disabled={pending} onClick={onDiscard}>
            {untracked ? <Trash2 size={ICON_SM} /> : <RotateCcw size={ICON_SM} />}
          </IconButton>
        ) : null}
        {onAction ? (
          <IconButton label={actionLabel} disabled={pending} onClick={onAction}>
            {action === 'stage' ? <Plus size={ICON_SM} /> : <Minus size={ICON_SM} />}
          </IconButton>
        ) : null}
      </div>
    </li>
  );
}

function changePaths(changes: readonly GitFileChange[]): string[] {
  return [
    ...new Set(
      changes.flatMap((change) => (change.oldPath ? [change.oldPath, change.path] : [change.path]))
    ),
  ];
}
