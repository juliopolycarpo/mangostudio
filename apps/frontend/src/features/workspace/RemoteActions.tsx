import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { GitBranchInfo } from '@mangostudio/shared/git';
import { CloudDownload, CloudUpload } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';
import { ApiError, cn, resolveApiErrorMessage } from '@/lib/utils';

import { DialogCodeBlock } from './components/DialogBlocks';
import { gitMessages } from './git-i18n';
import { readGitPanelPrefs } from './git-panel-prefs';
import { useGitFetch, useGitPull, useGitPush } from './hooks/use-git-state';
import { needsPush } from './needs-push';
import { remoteFailureGuidance } from './remote-failure-guidance';
import { shortHash } from './short-hash';

/**
 * Divergence the user can only get past by rewriting the remote branch, which
 * is a *rejected push* and nothing else. `NON_FAST_FORWARD` is deliberately
 * absent: it is what `git pull --ff-only` reports, and that pull already
 * advanced the remote-tracking ref to the very commits the user asked to
 * integrate. `REMOTE_CHANGED` is absent too: the user has to look at the remote
 * again first.
 *
 * @returns the remote commit the refused push reported, the only one a forced
 * push may replace.
 */
function replaceableRemoteTip(failure: unknown): string | undefined {
  return failure instanceof ApiError && failure.code === ERROR_CODES.HISTORY_DIVERGED
    ? failure.details?.tip
    : undefined;
}

export function RemoteActions({
  chatId,
  branch,
  failure,
  onFailureChange,
}: {
  readonly chatId: string;
  readonly branch: GitBranchInfo;
  readonly failure: unknown;
  readonly onFailureChange: (failure: unknown) => void;
}) {
  const { t } = useI18n(gitMessages);
  const plural = usePlural();
  const { toast } = useToast();
  const labels = t.git.remote;
  const targetLabels = t.git.pushTarget;
  // The remote commit the open force push dialog shows.
  const [forcePushTip, setForcePushTip] = useState<string | null>(null);
  const fetchMutation = useGitFetch(chatId);
  const pullMutation = useGitPull(chatId);
  const pushMutation = useGitPush(chatId);
  const pending = fetchMutation.isPending || pullMutation.isPending || pushMutation.isPending;

  const guidance = remoteFailureGuidance(failure, labels);
  // The leased force push is a recovery path, never a default affordance: it
  // only exists once a real push has been rejected as diverged.
  const replaceableTip = replaceableRemoteTip(failure);

  const run = async (operation: 'fetch' | 'pull' | 'push') => {
    try {
      let done: string;
      if (operation === 'fetch') {
        await fetchMutation.mutateAsync({ prune: readGitPanelPrefs().pruneOnFetch });
        done = labels.fetched;
      } else if (operation === 'pull') {
        await pullMutation.mutateAsync({});
        done = labels.pulled;
      } else {
        const { pushedTo } = await pushMutation.mutateAsync({});
        done = pushedTo ? formatMessage(targetLabels.pushed, { remote: pushedTo }) : labels.pushed;
      }
      onFailureChange(null);
      toast(done, 'success');
    } catch (error) {
      onFailureChange(error);
      // The notice below says it already, and a toast would cover the buttons it
      // points at.
      if (remoteFailureGuidance(error, labels) === null) {
        toast(resolveApiErrorMessage(error, labels.actionError), 'error');
      }
    }
  };

  const forcePush = async (tip: string) => {
    try {
      const { pushedTo } = await pushMutation.mutateAsync({ force: tip });
      onFailureChange(null);
      setForcePushTip(null);
      toast(
        pushedTo
          ? formatMessage(targetLabels.forcePushed, { remote: pushedTo })
          : labels.forcePushed,
        'success'
      );
    } catch (error) {
      onFailureChange(error);
      if (error instanceof ApiError && error.code === ERROR_CODES.REMOTE_CHANGED) {
        // The callout behind the dialog explains it.
        setForcePushTip(null);
        return;
      }
      toast(resolveApiErrorMessage(error, labels.actionError), 'error');
    }
  };

  const { pushTarget } = branch;
  // Zero as well: a target without a record of the branch has no number to show.
  const pushCount = (pushTarget ? pushTarget.unpushed : branch.ahead) || undefined;
  const pushLabel = () => {
    if (pushTarget) {
      const { remote } = pushTarget;
      if (!pushCount) return formatMessage(targetLabels.push, { remote });
      return plural(
        { one: targetLabels.pushCountOne, other: targetLabels.pushCountOther },
        pushCount,
        { remote }
      );
    }
    if (pushCount) return plural({ one: labels.pushOne, other: labels.pushOther }, pushCount);
    return branch.upstreamGone ? targetLabels.publishAgain : labels.publish;
  };
  const pullLabel = plural({ one: labels.pullOne, other: labels.pullOther }, branch.behind);

  return (
    <>
      <div className="flex shrink-0 items-center gap-1">
        <RemoteButton
          label={labels.fetch}
          disabled={pending}
          onClick={() => void run('fetch')}
          icon={<CloudDownload size={ICON_SM} />}
        />
        {branch.behind > 0 ? (
          <RemoteButton
            label={pullLabel}
            badge={branch.behind}
            highlight
            disabled={pending}
            onClick={() => void run('pull')}
            icon={<CloudDownload size={ICON_SM} />}
          />
        ) : null}
        {/*
          A branch with no upstream reports ahead: 0, so it needs its own entry
          point — otherwise a freshly created branch could never be published.
        */}
        {needsPush(branch) ? (
          <RemoteButton
            label={pushLabel()}
            badge={pushCount}
            highlight
            disabled={pending}
            onClick={() => void run('push')}
            icon={<CloudUpload size={ICON_SM} />}
          />
        ) : null}
      </div>

      {guidance ? (
        <Callout tone="warning" className="mt-2 w-full">
          {/* Announced, since no toast says it. */}
          <output className="block">{guidance}</output>
          {replaceableTip ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              disabled={pending}
              onClick={() => setForcePushTip(replaceableTip)}
            >
              {labels.forcePush}
            </Button>
          ) : null}
        </Callout>
      ) : null}

      {forcePushTip ? (
        <ConfirmDialog
          title={labels.forcePushConfirmTitle}
          description={labels.forcePushConfirmHint}
          confirmLabel={labels.forcePushConfirm}
          cancelLabel={labels.forcePushCancel}
          isPending={pushMutation.isPending}
          onConfirm={() => void forcePush(forcePushTip)}
          onCancel={() => setForcePushTip(null)}
        >
          <DialogCodeBlock>{shortHash(forcePushTip)}</DialogCodeBlock>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function RemoteButton({
  label,
  icon,
  badge,
  highlight = false,
  disabled,
  onClick,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly badge?: number;
  readonly highlight?: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="subtle"
      size="sm"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn('gap-1 px-1.5', highlight ? 'text-fg' : 'text-fg-muted')}
    >
      {icon}
      {badge !== undefined ? <span className="font-mono text-micro">{badge}</span> : null}
    </Button>
  );
}
