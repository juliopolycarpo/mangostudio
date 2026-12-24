import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { GitBranchInfo } from '@mangostudio/shared/git';
import { CloudDownload, CloudUpload } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';
import { ApiError, cn, resolveApiErrorMessage } from '@/lib/utils';

import { DialogCodeBlock } from './components/DialogBlocks';
import { readGitPanelPrefs } from './git-panel-prefs';
import { useGitFetch, useGitPull, useGitPush } from './hooks/use-git-state';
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
  const { t } = useI18n();
  const { toast } = useToast();
  const labels = t.git.remote;
  // The remote commit the open force push dialog shows.
  const [forcePushTip, setForcePushTip] = useState<string | null>(null);
  const fetchMutation = useGitFetch(chatId);
  const pullMutation = useGitPull(chatId);
  const pushMutation = useGitPush(chatId);
  const pending = fetchMutation.isPending || pullMutation.isPending || pushMutation.isPending;

  const resolveGuidance = (error: unknown): string | null => {
    if (!(error instanceof ApiError)) return null;
    if (error.code === ERROR_CODES.AUTH_REQUIRED) return labels.authRequired;
    if (error.code === ERROR_CODES.NON_FAST_FORWARD) return labels.nonFastForward;
    if (error.code === ERROR_CODES.HISTORY_DIVERGED) return labels.historyDiverged;
    if (error.code === ERROR_CODES.REMOTE_CHANGED) return labels.remoteChanged;
    return null;
  };

  const guidance = resolveGuidance(failure);
  // The leased force push is a recovery path, never a default affordance: it
  // only exists once a real push has been rejected as diverged.
  const replaceableTip = branch.upstream ? replaceableRemoteTip(failure) : undefined;

  const run = async (operation: 'fetch' | 'pull' | 'push') => {
    try {
      if (operation === 'fetch') {
        await fetchMutation.mutateAsync({ prune: readGitPanelPrefs().pruneOnFetch });
      } else if (operation === 'pull') {
        await pullMutation.mutateAsync({});
      } else {
        await pushMutation.mutateAsync({});
      }
      onFailureChange(null);
      toast(
        operation === 'fetch'
          ? labels.fetched
          : operation === 'pull'
            ? labels.pulled
            : labels.pushed,
        'success'
      );
    } catch (error) {
      onFailureChange(error);
      toast(resolveApiErrorMessage(error, labels.actionError), 'error');
    }
  };

  const forcePush = async (tip: string) => {
    try {
      await pushMutation.mutateAsync({ force: tip });
      onFailureChange(null);
      setForcePushTip(null);
      toast(labels.forcePushed, 'success');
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

  const pushLabel = branch.upstream
    ? formatMessage(labels.push, { count: String(branch.ahead) })
    : labels.publish;
  const pullLabel = formatMessage(labels.pull, { count: String(branch.behind) });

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
        {branch.name !== null && (branch.ahead > 0 || !branch.upstream) ? (
          <RemoteButton
            label={pushLabel}
            badge={branch.upstream ? branch.ahead : undefined}
            highlight
            disabled={pending}
            onClick={() => void run('push')}
            icon={<CloudUpload size={ICON_SM} />}
          />
        ) : null}
      </div>

      {guidance ? (
        <Callout tone="warning" className="mt-2 w-full">
          <p>{guidance}</p>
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
