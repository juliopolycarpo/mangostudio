/** One backup set a wizard's apply left behind, with its Undo and what the undo did. */

import { Undo2 } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_MD } from '@/lib/icon-sizes';

import type { BackupTarget, BackupUndoController } from '../hooks/use-backup-undo';
import { InlineNote } from './InlineNote';

interface BackupHandleProps {
  readonly handle: BackupTarget;
  readonly backupUndo: BackupUndoController;
  readonly environmentName: (environmentId: string) => string;
  readonly undoLabel: string;
  /** Names each destination the undo left alone, not only how many there were. */
  readonly listSkippedPaths?: boolean;
  /** Told apart in tests: `backup-handle`, or `removal-backup-handle` with a prefix. */
  readonly testIdPrefix?: string;
}

export function BackupHandle({
  handle,
  backupUndo,
  environmentName,
  undoLabel,
  listSkippedPaths = false,
  testIdPrefix = '',
}: BackupHandleProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library.result;
  const state = backupUndo.stateOf(handle);
  const isUndoing = state?.status === 'pending';

  return (
    <div
      className="space-y-3 rounded-md border border-stroke bg-surface p-4"
      data-testid={`${testIdPrefix}backup-handle`}
      data-environment-id={handle.environmentId}
    >
      <p className="break-all font-mono text-fg-muted text-micro">
        {environmentName(handle.environmentId)} ·{' '}
        {formatMessage(l.backupId, { id: handle.backupId })}
      </p>
      {state?.status === 'done' ? (
        <div className="space-y-2" data-testid={`${testIdPrefix}undo-result`}>
          <p className="text-fg text-sm">
            {formatMessage(l.undone, {
              restored: String(state.result.restored.length),
              removed: String(state.result.removed.length),
            })}
          </p>
          {state.result.skipped.length > 0 && (
            <InlineNote tone="info">
              {formatMessage(l.undoSkipped, { count: String(state.result.skipped.length) })}
            </InlineNote>
          )}
          {listSkippedPaths && (
            <ul className="space-y-0.5">
              {state.result.skipped.map((skipped) => (
                <li key={skipped.destinationPath} className="text-fg-muted text-xs">
                  {skipped.destinationPath} — {l.undoSkipReason[skipped.reason]}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => backupUndo.undo(handle)}
          loading={isUndoing}
          data-testid={`${testIdPrefix}undo-button`}
        >
          <Undo2 size={ICON_MD} />
          {isUndoing ? l.undoing : undoLabel}
        </Button>
      )}
      {state?.status === 'failed' && <InlineNote tone="danger">{l.undoError}</InlineNote>}
    </div>
  );
}
