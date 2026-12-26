/** One backup set a wizard's apply left behind, with its Undo and what the undo did. */

import type { PropagationUndo } from '@mangostudio/shared/library';
import { Undo2 } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD } from '@/lib/icon-sizes';

import type { BackupTarget, BackupUndoController } from '../hooks/use-backup-undo';
import { InlineNote } from './InlineNote';

/** Each destination an undo left alone, and why. */
export function UndoSkipped({ skipped }: { readonly skipped: PropagationUndo['skipped'] }) {
  const { t } = useI18n(libraryMessages);
  const plural = usePlural();
  const l = t.library.result;
  if (skipped.length === 0) return null;
  return (
    <>
      <InlineNote tone="info">
        {plural({ one: l.undoSkippedOne, other: l.undoSkippedOther }, skipped.length)}
      </InlineNote>
      <ul className="space-y-0.5">
        {skipped.map(({ destinationPath, reason, reasonPaths = [], detail = '' }) => (
          <li key={destinationPath} className="break-words text-fg-muted text-xs">
            {destinationPath} —{' '}
            {formatMessage(l.undoSkipReason[reason], { paths: reasonPaths.join(', '), detail })}
          </li>
        ))}
      </ul>
    </>
  );
}

interface BackupHandleProps {
  readonly handle: BackupTarget;
  readonly backupUndo: BackupUndoController;
  readonly environmentName: (environmentId: string) => string;
  readonly undoLabel: string;
  /** Told apart in tests: `backup-handle`, or `removal-backup-handle` with a prefix. */
  readonly testIdPrefix?: string;
}

export function BackupHandle({
  handle,
  backupUndo,
  environmentName,
  undoLabel,
  testIdPrefix = '',
}: BackupHandleProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library.result;
  const state = backupUndo.stateOf(handle);
  const isUndoing = state?.status === 'pending';

  return (
    <div
      className="rounded-md border border-stroke bg-surface p-4"
      data-testid={`${testIdPrefix}backup-handle`}
      data-environment-id={handle.environmentId}
    >
      <p className="break-all font-mono text-fg-muted text-micro">
        {environmentName(handle.environmentId)} ·{' '}
        {formatMessage(l.backupId, { id: handle.backupId })}
      </p>
      {state?.status !== 'done' && (
        <Button
          size="sm"
          variant="secondary"
          className="mt-3"
          onClick={() => backupUndo.undo(handle)}
          loading={isUndoing}
          data-testid={`${testIdPrefix}undo-button`}
        >
          <Undo2 size={ICON_MD} />
          {isUndoing ? l.undoing : undoLabel}
        </Button>
      )}
      {/* Always drawn, so that a screen reader follows it from before the answer arrives. */}
      <div
        // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The status live region announces changes without implying a calculation output.
        role="status"
      >
        {state?.status === 'done' && (
          <div className="mt-3 space-y-2" data-testid={`${testIdPrefix}undo-result`}>
            <p className="text-fg text-sm">
              {formatMessage(l.undone, {
                restored: String(state.result.restored.length),
                removed: String(state.result.removed.length),
              })}
            </p>
            <UndoSkipped skipped={state.result.skipped} />
          </div>
        )}
        {state?.status === 'failed' && (
          <InlineNote tone="danger" className="mt-3">
            {l.undoError}
          </InlineNote>
        )}
      </div>
    </div>
  );
}
