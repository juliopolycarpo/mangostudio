import { ERROR_CODES } from '@mangostudio/shared/errors';
import type {
  RevertConflictDetails,
  RevertConflictReason,
  UncheckpointedWriteSource,
} from '@mangostudio/shared/file-checkpoints';
import { useState } from 'react';

import { useToast } from '@/components/ui/Toast';
import { useI18n } from '@/hooks/use-i18n';
import { ApiError, cn } from '@/lib/utils';

import { useRevertChatFileCheckpoints } from '../hooks/use-chat-file-checkpoints';
import { TURN_ACTION_REVEAL } from '../lib/turn-action-reveal';
import { revertedMessage } from '../lib/uncheckpointed-copy';
import { RevertFileChangesDialog } from './RevertFileChangesDialog';

interface RevertFileChangesButtonProps {
  chatId: string;
  messageId: string;
  /**
   * From the preview, so the dialog can name what the revert will leave in
   * place before the user confirms.
   */
  uncheckpointedSources?: ReadonlyArray<UncheckpointedWriteSource>;
  /** From the preview: what a file tool could have changed without a stored copy. */
  unrecordedPaths?: ReadonlyArray<string>;
  /** From the preview: no file of this message has a stored copy. */
  nothingRecorded?: boolean;
  /** From the preview: at least one row came from a shell workspace capture. */
  includesShellCapture?: boolean;
  /** From the preview: files the user or another program also changed during the turn. */
  pathsChangedByOthers?: ReadonlyArray<string>;
}

type RevertErrorMessages = { outsideWorkdir: string; failed: string };

export function revertErrorMessage(error: unknown, labels: RevertErrorMessages): string {
  if (!(error instanceof ApiError)) return labels.failed;

  switch (error.code) {
    // Revert re-checks containment against the chat workdir, so a turn that ran
    // before the restriction was enabled can fail here.
    case ERROR_CODES.PERMISSION_DENIED:
      return labels.outsideWorkdir;
    default:
      return labels.failed;
  }
}

/** The path that stopped a revert and why, or null for any other failure. */
function revertConflict(
  error: unknown,
  conflicts: Record<RevertConflictReason, unknown>
): RevertConflictDetails | null {
  if (!(error instanceof ApiError) || error.code !== ERROR_CODES.CONFLICT) return null;
  const { path, reason } = error.details ?? {};
  if (!path || !reason || !Object.hasOwn(conflicts, reason)) return null;
  return { path, reason: reason as RevertConflictReason };
}

/** Reverts filesystem mutations recorded for one assistant message. */
export function RevertFileChangesButton({
  chatId,
  messageId,
  uncheckpointedSources,
  unrecordedPaths,
  nothingRecorded,
  includesShellCapture,
  pathsChangedByOthers,
}: RevertFileChangesButtonProps) {
  const { t, locale } = useI18n();
  const { toast } = useToast();
  const labels = t.chat.fileCheckpoints;
  const revert = useRevertChatFileCheckpoints(chatId);
  const [isConfirming, setIsConfirming] = useState(false);

  const handleConfirm = () => {
    revert.mutate(messageId, {
      onSuccess: (data) => {
        setIsConfirming(false);
        // The server's own answer, not the preview: the turn may have run an
        // uncheckpointed tool after the list was last fetched.
        toast(
          revertedMessage(
            data?.revertedFiles ?? 0,
            data?.uncheckpointedSources ?? [],
            labels,
            locale
          ),
          'success'
        );
      },
      onError: (error) => {
        // The dialog stays open to name the path: a toast is gone before the
        // person has found the file.
        if (revertConflict(error, labels.conflicts)) return;
        setIsConfirming(false);
        // The code is the contract; the server's own message is English-only and
        // must not reach the UI.
        toast(revertErrorMessage(error, labels), 'error');
      },
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setIsConfirming(true)}
        disabled={revert.isPending}
        // Revealed with the turn's other actions, like the copy button beside it.
        className={cn(
          '-my-0.5 flex h-6 shrink-0 cursor-pointer items-center rounded-sm px-2 text-xs text-fg-muted transition-colors enabled:hover:bg-fill-hover enabled:hover:text-fg disabled:cursor-not-allowed',
          TURN_ACTION_REVEAL
        )}
      >
        {revert.isPending ? labels.reverting : labels.revert}
      </button>
      {isConfirming && (
        <RevertFileChangesDialog
          isReverting={revert.isPending}
          uncheckpointedSources={uncheckpointedSources}
          unrecordedPaths={unrecordedPaths}
          nothingRecorded={nothingRecorded}
          includesShellCapture={includesShellCapture}
          pathsChangedByOthers={pathsChangedByOthers}
          conflict={revertConflict(revert.error, labels.conflicts)}
          onConfirm={handleConfirm}
          onCancel={() => {
            setIsConfirming(false);
            revert.reset();
          }}
        />
      )}
    </>
  );
}
