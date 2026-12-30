import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { GitBranchInfo } from '@mangostudio/shared/git';
import { Check, History, Sparkles } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { MenuItem, MenuSeparator } from '@/components/ui/Menu';
import { SplitButton } from '@/components/ui/SplitButton';
import { useToast } from '@/components/ui/Toast';
import { gitMessages } from '@/features/workspace/git-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD, ICON_SM } from '@/lib/icon-sizes';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { commitErrorMessage } from './commit-error-message';
import { useCommit, useGitPull, useGitPush, useStagePaths } from './hooks/use-git-state';
import { remoteFailureGuidance } from './remote-failure-guidance';
import { shortHash } from './short-hash';

export type CommitAction =
  'commit' | 'stage-all-and-commit' | 'commit-and-push' | 'commit-and-sync' | 'amend';

interface CommitActionsInput {
  readonly chatId: string;
  readonly title: string;
  readonly body: string;
  readonly amend: boolean;
  /** The commit whose message the form shows; undefined until it is read. */
  readonly amendedHash: string | undefined;
  readonly onCommitted: () => void;
  readonly onEnterAmend: () => void;
  readonly onExitAmend: () => void;
  /** Surfaces a failed push to the shared remote guidance banner. */
  readonly onRemoteFailure: (error: unknown) => void;
}

export interface CommitActionsController {
  readonly run: (action: CommitAction) => Promise<void>;
  readonly pending: boolean;
}

/**
 * Chains the mutations behind each menu entry, stopping at the first failure
 * and naming the step that failed — a commit that landed before a push failed
 * must not be reported as a failed commit.
 */
export function useCommitActions({
  chatId,
  title,
  body,
  amend,
  amendedHash,
  onCommitted,
  onEnterAmend,
  onExitAmend,
  onRemoteFailure,
}: CommitActionsInput): CommitActionsController {
  const { t } = useI18n(gitMessages);
  const { toast } = useToast();
  const labels = t.git.commitActions;
  const commitLabels = t.git.commit;
  const stageMutation = useStagePaths(chatId);
  const commitMutation = useCommit(chatId);
  const pullMutation = useGitPull(chatId);
  const pushMutation = useGitPush(chatId);

  // Without the hash there is nothing to name as the commit to replace.
  const awaitingAmendTarget = amend && amendedHash === undefined;

  /** `outcome` says which step failed and whether there is a commit; the reason goes below it. */
  const reportRemoteFailure = (outcome: string, error: unknown) => {
    onRemoteFailure(error);
    const reason = remoteFailureGuidance(error, t.git.remote) ?? apiErrorReason(error);
    toast(reason ? `${outcome}\n${reason}` : outcome, 'error');
  };

  const run = async (action: CommitAction) => {
    if (action === 'amend') {
      onEnterAmend();
      return;
    }

    const trimmedTitle = title.trim();
    if (!trimmedTitle || awaitingAmendTarget) return;

    if (action === 'stage-all-and-commit') {
      try {
        await stageMutation.mutateAsync({ all: true });
      } catch (error) {
        const marked = error instanceof ApiError && error.code === ERROR_CODES.CONFLICT_MARKERS;
        toast(
          marked
            ? `${labels.stageFailed}\n${t.git.conflicts.markersTitle}`
            : resolveApiErrorMessage(error, labels.stageFailed),
          'error'
        );
        return;
      }
    }

    // A sync pulls first: with a new remote commit, committing first makes the
    // branch diverge from it, and no fast-forward can bring it in after that.
    let pullAfterCommit = false;
    if (action === 'commit-and-sync') {
      try {
        await pullMutation.mutateAsync({});
      } catch (error) {
        // Git does not pull into an unfinished merge, and this commit finishes it.
        pullAfterCommit =
          error instanceof ApiError && error.code === ERROR_CODES.GIT_OPERATION_UNFINISHED;
        if (!pullAfterCommit) {
          reportRemoteFailure(labels.pullFailedFirst, error);
          return;
        }
      }
    }

    let committed: string;
    try {
      const response = await commitMutation.mutateAsync({
        title: trimmedTitle,
        body: body.trim(),
        ...(amend && { amend: amendedHash }),
      });
      committed = shortHash(response.hash);
    } catch (error) {
      if (error instanceof ApiError && error.code === ERROR_CODES.HEAD_CHANGED) {
        // The form keeps its text; entering amend again reads the new commit.
        onExitAmend();
        toast(commitLabels.amendTargetChanged, 'error');
        return;
      }
      toast(commitErrorMessage(error, commitLabels), 'error');
      return;
    }
    onCommitted();

    if (action === 'commit' || action === 'stage-all-and-commit') {
      toast(formatMessage(commitLabels.success, { hash: committed }), 'success');
      return;
    }

    if (pullAfterCommit) {
      try {
        await pullMutation.mutateAsync({});
      } catch (error) {
        reportRemoteFailure(labels.pullFailed, error);
        return;
      }
    }

    let pushedTo: string | undefined;
    try {
      ({ pushedTo } = await pushMutation.mutateAsync({}));
    } catch (error) {
      reportRemoteFailure(labels.pushFailed, error);
      return;
    }
    // The banner describes a remote operation that failed; a push that just
    // succeeded retires it, exactly as the branch-row buttons do.
    onRemoteFailure(null);
    const synced = action === 'commit-and-sync';
    if (pushedTo) {
      const { committedAndPushed, committedAndSynced } = t.git.pushTarget;
      const success = synced ? committedAndSynced : committedAndPushed;
      toast(formatMessage(success, { hash: committed, remote: pushedTo }), 'success');
      return;
    }
    toast(formatMessage(synced ? labels.synced : labels.pushed, { hash: committed }), 'success');
  };

  return {
    run,
    pending:
      awaitingAmendTarget ||
      stageMutation.isPending ||
      commitMutation.isPending ||
      pullMutation.isPending ||
      pushMutation.isPending,
  };
}

/** What the hub or Git says about a failure, without the hub's bare "Pushing changes failed.". */
function apiErrorReason(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === ERROR_CODES.GIT_COMMAND_FAILED) return error.details?.stderr ?? null;
  return error.serverMessage;
}

export function CommitActions({
  actions,
  branch,
  amend,
  hasTitle,
  hasStagedChanges,
  canStageAll,
  generating,
  canGenerate,
  onGenerate,
}: {
  readonly actions: CommitActionsController;
  readonly branch: GitBranchInfo;
  readonly amend: boolean;
  readonly hasTitle: boolean;
  readonly hasStagedChanges: boolean;
  readonly canStageAll: boolean;
  readonly generating: boolean;
  readonly canGenerate: boolean;
  readonly onGenerate: () => void;
}) {
  const { t } = useI18n(gitMessages);
  const labels = t.git.commitActions;
  const commitLabels = t.git.commit;
  const [menuOpen, setMenuOpen] = useState(false);

  const busy = actions.pending || generating;
  // Amending replaces HEAD, so it commits even with nothing staged.
  const canCommit = hasTitle && (hasStagedChanges || amend);
  // A filled form and a dead primary button, with nothing in the panel saying
  // why: say it, and name the menu entry that is the way forward. Without a
  // title the empty field already explains the button.
  const showStageHint = hasTitle && !hasStagedChanges && !amend && canStageAll;
  const select = (action: CommitAction) => {
    setMenuOpen(false);
    void actions.run(action);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-stretch gap-2">
        <Button
          type="button"
          variant="secondary"
          size="icon-sm"
          aria-label={commitLabels.generate}
          title={generating ? commitLabels.generating : commitLabels.generate}
          disabled={!canGenerate || busy}
          onClick={onGenerate}
          className="shrink-0 text-fg-muted"
        >
          <Sparkles size={ICON_SM} className={generating ? 'animate-pulse' : undefined} />
        </Button>
        <SplitButton
          className="flex-1"
          onClick={() => void actions.run('commit')}
          loading={actions.pending}
          disabled={busy || !canCommit}
          menuDisabled={busy}
          menuLabel={labels.menu}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          menu={
            <>
              <MenuItem disabled={!canCommit} onSelect={() => select('commit')}>
                {labels.commit}
              </MenuItem>
              <MenuItem
                disabled={!hasTitle || !canStageAll}
                onSelect={() => select('stage-all-and-commit')}
              >
                {labels.stageAllAndCommit}
              </MenuItem>
              <MenuItem
                disabled={!canCommit || branch.name === null}
                onSelect={() => select('commit-and-push')}
              >
                {labels.commitAndPush}
              </MenuItem>
              <MenuItem
                disabled={!canCommit || !branch.upstream || branch.upstreamGone}
                onSelect={() => select('commit-and-sync')}
              >
                {labels.commitAndSync}
              </MenuItem>
              <MenuSeparator />
              <MenuItem icon={<History size={ICON_MD} />} onSelect={() => select('amend')}>
                {commitLabels.amendLabel}
              </MenuItem>
            </>
          }
        >
          <Check size={ICON_SM} className="shrink-0" />
          <span className="truncate">
            {actions.pending ? commitLabels.submitting : commitLabels.submit}
          </span>
        </SplitButton>
      </div>
      {showStageHint ? (
        <p className="text-xs text-fg-muted">
          {formatMessage(labels.nothingStagedHint, { action: labels.stageAllAndCommit })}
        </p>
      ) : null}
    </div>
  );
}
