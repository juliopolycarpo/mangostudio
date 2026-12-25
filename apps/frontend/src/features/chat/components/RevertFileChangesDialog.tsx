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
  /** Files whose changes by the user or another program the revert removes too. */
  pathsChangedByOthers?: ReadonlyArray<string>;
  onConfirm: () => void;
  onCancel: () => void;
}

export function RevertFileChangesDialog({
  isReverting,
  uncheckpointedSources,
  includesShellCapture,
  pathsChangedByOthers = [],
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
      {pathsChangedByOthers.length > 0 && (
        <Callout tone="warning" title={labels.changedByOthersNote}>
          <ul className="max-h-32 overflow-y-auto font-mono text-xs">
            {pathsChangedByOthers.map((path) => (
              <li key={path} className="break-all">
                {path}
              </li>
            ))}
          </ul>
        </Callout>
      )}
      {warning && <Callout tone="warning" title={warning} />}
      {includesShellCapture && <Callout tone="warning" title={labels.shellCaptureNote} />}
    </ConfirmDialog>
  );
}
