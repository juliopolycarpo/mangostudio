/**
 * Confirmation dialog for reverting one assistant message's file mutations.
 */

import type {
  RevertConflictDetails,
  UncheckpointedWriteSource,
} from '@mangostudio/shared/file-checkpoints';

import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useI18n } from '@/hooks/use-i18n';

import { uncheckpointedWarning } from '../lib/uncheckpointed-copy';

interface RevertFileChangesDialogProps {
  isReverting: boolean;
  /** Classes of write this turn made that the revert will leave in place. */
  uncheckpointedSources?: ReadonlyArray<UncheckpointedWriteSource>;
  /** With the `file` source: what a file tool could have changed without a copy. */
  unrecordedPaths?: ReadonlyArray<string>;
  /** No file has a stored copy, so there is nothing to confirm. */
  nothingRecorded?: boolean;
  /**
   * Some rows were found by comparing the workspace around a shell command, so
   * the revert can also undo another process's edit. Said only when true: most
   * reverts have no such row and the sentence would be false there.
   */
  includesShellCapture?: boolean;
  /** Files whose changes by the user or another program the revert removes too. */
  pathsChangedByOthers?: ReadonlyArray<string>;
  /** What stopped the last attempt; the person clears it and confirms again. */
  conflict?: RevertConflictDetails | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function RevertFileChangesDialog({
  isReverting,
  uncheckpointedSources,
  unrecordedPaths = [],
  nothingRecorded,
  includesShellCapture,
  pathsChangedByOthers = [],
  conflict,
  onConfirm,
  onCancel,
}: RevertFileChangesDialogProps) {
  const { t } = useI18n();
  const labels = t.chat.fileCheckpoints;
  const warning = uncheckpointedWarning(uncheckpointedSources ?? [], labels);

  return (
    <ConfirmDialog
      title={labels.confirmTitle}
      description={nothingRecorded ? labels.confirmBodyNothingRecorded : labels.confirmBody}
      confirmLabel={nothingRecorded ? undefined : labels.confirmAction}
      cancelLabel={nothingRecorded ? labels.close : labels.cancel}
      isPending={isReverting}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      {conflict && (
        <Callout role="alert" tone="danger" title={labels.conflicts[conflict.reason].title}>
          <p className="break-all font-mono text-xs">{conflict.path}</p>
          <p>{labels.conflicts[conflict.reason].hint}</p>
        </Callout>
      )}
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
      {uncheckpointedSources?.includes('file') && (
        <Callout tone="warning" title={labels.unrecordedFileNote}>
          <ul className="max-h-32 overflow-y-auto font-mono text-xs">
            {unrecordedPaths.map((path) => (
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
