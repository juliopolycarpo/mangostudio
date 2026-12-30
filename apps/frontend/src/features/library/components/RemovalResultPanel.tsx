/**
 * What the removal did, and the way back out of it.
 *
 * Undo and what it did come before the lists, which can be longer than the dialog.
 * It is the most prominent control on the panel because the realization
 * usually arrives a minute later — and for a last-copy removal the backup is
 * the only remaining copy, so the panel says which rows those were.
 */

import type { RemovalApply } from '@mangostudio/shared/library';

import { Callout } from '@/components/ui/Callout';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { resourceKeyLabel } from '../format';
import { backupTargetKey, type BackupUndoController } from '../hooks/use-backup-undo';
import { BackupHandle } from './BackupHandle';
import { InlineNote } from './InlineNote';
import { ResultRow, ResultSection } from './ResultList';

interface RemovalResultPanelProps {
  readonly result: RemovalApply | undefined;
  readonly backupUndo: BackupUndoController;
  readonly environmentName: (environmentId: string) => string;
}

export function RemovalResultPanel({
  result,
  backupUndo,
  environmentName,
}: RemovalResultPanelProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;

  if (!result) return null;

  const rolledBack = result.failed.length > 0 && !result.partial;
  // Only the copies the apply itself decided about. A location the user
  // unchecked, or one that held nothing, is not news — but a copy the run never
  // reached, or put back on its way out, was shown as scheduled for removal and
  // would otherwise vanish from the report entirely.
  const unresolved = result.kept.filter(
    (kept) => kept.reason === 'not-attempted' || kept.reason === 'rolled-back'
  );

  return (
    <div className="space-y-4" data-testid="removal-result-panel" data-partial={result.partial}>
      {result.partial && (
        <Callout tone="danger" title={l.removal.resultPartial} data-testid="partial-warning" />
      )}
      {rolledBack && (
        <Callout tone="info" title={l.removal.resultRolledBack} data-testid="rolled-back" />
      )}
      {result.removed.length > 0 && (
        <p className="text-fg text-sm">
          {formatMessage(l.removal.removedCount, { count: String(result.removed.length) })}
        </p>
      )}
      {result.removed.length === 0 && result.failed.length === 0 && (
        <p className="text-fg-muted text-sm">{l.removal.resultNone}</p>
      )}

      {/*
        One set per machine, so one restore per machine. A removal's backup is
        the only remaining copy of what it deleted, and a single button that
        restored some machines and not others would be the worst thing this
        panel could offer.
      */}
      {result.backups.map((handle) => (
        <BackupHandle
          key={backupTargetKey(handle)}
          handle={handle}
          backupUndo={backupUndo}
          environmentName={environmentName}
          undoLabel={l.removal.restore}
          testIdPrefix="removal-"
        />
      ))}

      {result.removed.length > 0 && (
        <ResultSection heading={l.removal.resultRemovedHeading}>
          {result.removed.map((removed) => (
            <ResultRow
              key={`${removed.environmentId}:${removed.resourceKey}:${removed.locationId}`}
              outcome="done"
              title={resourceKeyLabel(removed.resourceKey, l.kinds)}
              testId="removed-row"
            >
              <span className="block break-all font-mono text-fg-muted text-micro">
                {environmentName(removed.environmentId)} · {removed.path}
              </span>
              {removed.lastCopy && (
                <InlineNote tone="danger" data-testid="last-copy-removed">
                  {l.removal.resultLastCopy}
                </InlineNote>
              )}
            </ResultRow>
          ))}
        </ResultSection>
      )}

      {result.failed.length > 0 && (
        <ResultSection heading={l.result.failedHeading}>
          {result.failed.map((failure) => (
            <ResultRow
              key={`${failure.environmentId}:${failure.resourceKey}:${failure.locationId}`}
              outcome="failed"
              title={resourceKeyLabel(failure.resourceKey, l.kinds)}
              testId="failed-row"
            >
              <span className="block text-fg-muted text-xs">
                {environmentName(failure.environmentId)} — {l.removalFailureReason[failure.reason]}
              </span>
            </ResultRow>
          ))}
        </ResultSection>
      )}

      {unresolved.length > 0 && (
        <ResultSection heading={l.removal.resultKeptHeading}>
          {unresolved.map((kept) => (
            <ResultRow
              key={`${kept.environmentId}:${kept.resourceKey}:${kept.locationId}`}
              outcome="kept"
              title={resourceKeyLabel(kept.resourceKey, l.kinds)}
              testId="kept-row"
            >
              <span className="block text-fg-muted text-xs">
                {environmentName(kept.environmentId)} — {l.removalKeptReason[kept.reason]}
              </span>
            </ResultRow>
          ))}
        </ResultSection>
      )}
    </div>
  );
}
