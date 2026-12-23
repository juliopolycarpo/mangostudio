/**
 * Confirmation dialog for reverting one assistant message's file mutations.
 */

import type { UncheckpointedWriteSource } from '@mangostudio/shared/file-checkpoints';

import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useI18n } from '@/hooks/use-i18n';

import { uncheckpointedWarning } from '../lib/uncheckpointed-copy';

interface RevertFileChangesDialogProps {
  isReverting: boolean;
  /** Classes of write this turn made that the revert will leave in place. */
  uncheckpointedSources?: ReadonlyArray<UncheckpointedWriteSource>;
  /**
   * Some rows were found by comparing the workspace around a shell command, so
   * the revert can also undo another process's edit. Said only when true: most
   * reverts have no such row and the sentence would be false there.
   */
  includesShellCapture?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function RevertFileChangesDialog({
  isReverting,
  uncheckpointedSources,
  includesShellCapture,
  onConfirm,
  onCancel,
}: RevertFileChangesDialogProps) {
  const { t } = useI18n();
  const labels = t.chat.fileCheckpoints;
  const warning = uncheckpointedWarning(uncheckpointedSources ?? [], labels);

  return (
    <ConfirmDialog
      title={labels.confirmTitle}
      description={labels.confirmBody}
      confirmLabel={labels.confirmAction}
      cancelLabel={labels.cancel}
      isPending={isReverting}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      {warning && <Callout tone="warning" title={warning} />}
      {includesShellCapture && <Callout tone="warning" title={labels.shellCaptureNote} />}
    </ConfirmDialog>
  );
}
