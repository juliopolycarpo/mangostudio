/**
 * What the apply did, and the way back out of it.
 *
 * Undo and what it did come before the lists, which can be longer than the dialog.
 * It is prominent because the realization usually arrives a minute later, not
 * immediately — and `partial: true` is called out loudly, since that is the one
 * case where a failure left writes on disk that compensation could not remove.
 *
 * An apply that spanned machines produced one backup set per machine, so it gets
 * one Undo per machine. There is deliberately no "undo everything" button: each
 * one is a separate conversation with a separate host, any of which can be
 * offline, and a single button that half-worked would be the worst outcome here.
 */

import type { PropagationApply } from '@mangostudio/shared/library';

import { Callout } from '@/components/ui/Callout';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { resourceKeyLabel } from '../format';
import { backupTargetKey, type BackupUndoController } from '../hooks/use-backup-undo';
import { BackupHandle } from './BackupHandle';
import { ResultRow, ResultSection } from './ResultList';

interface ResultPanelProps {
  readonly result: PropagationApply | undefined;
  readonly backupUndo: BackupUndoController;
  readonly environmentName: (environmentId: string) => string;
}

export function ResultPanel({ result, backupUndo, environmentName }: ResultPanelProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;

  if (!result) return null;

  const rolledBack = result.failed.length > 0 && !result.partial;
  // A place the user left unticked is not news, and a wizard over several resources and
  // machines has far more of those than of anything else.
  const skipped = result.skipped.filter(({ reason }) => reason !== 'user-skipped');

  return (
    <div className="space-y-4" data-testid="result-panel" data-partial={result.partial}>
      {result.partial && (
        <Callout tone="danger" title={l.result.partial} data-testid="partial-warning" />
      )}
      {rolledBack && <Callout tone="info" title={l.result.rolledBack} data-testid="rolled-back" />}
      {result.applied.length > 0 && (
        <p className="text-fg text-sm">
          {formatMessage(l.result.writtenCount, { count: String(result.applied.length) })}
        </p>
      )}
      {result.applied.length === 0 && result.failed.length === 0 && (
        <p className="text-fg-muted text-sm">{l.result.none}</p>
      )}

      {result.backups.map((handle) => (
        <BackupHandle
          key={backupTargetKey(handle)}
          handle={handle}
          backupUndo={backupUndo}
          environmentName={environmentName}
          undoLabel={l.result.undo}
        />
      ))}

      {result.applied.length > 0 && (
        <ResultSection heading={l.result.appliedHeading}>
          {result.applied.map((applied) => (
            <ResultRow
              key={`${applied.environmentId}:${applied.resourceKey}:${applied.locationId}`}
              outcome="done"
              title={resourceKeyLabel(applied.resourceKey, l.kinds)}
              testId="applied-row"
            >
              <span className="block break-all font-mono text-fg-muted text-micro">
                {environmentName(applied.environmentId)} · {applied.destinationPath}
              </span>
              {applied.alsoChanges && (
                <span className="block break-all text-fg-muted text-xs">
                  {formatMessage(l.result.alsoChanged, {
                    paths: applied.alsoChanges.map(({ path }) => path).join(', '),
                  })}
                </span>
              )}
              {applied.adaptation && (
                <span className="block text-fg-muted text-xs">
                  {l.adaptation.strategy[applied.adaptation.strategy]}
                  {applied.adaptation.provenance &&
                    ` — ${formatMessage(l.adaptation.provenance, {
                      model: applied.adaptation.provenance.modelId,
                      version: applied.adaptation.provenance.promptVersion,
                    })}`}
                </span>
              )}
              {applied.adaptation?.notes.map((note) => (
                <span
                  key={`${note.code}:${note.field ?? ''}`}
                  className="block text-fg-muted text-xs"
                >
                  {l.adaptation.note[note.code]}
                  {note.field ? ` ${note.field}` : ''} — {note.message}
                </span>
              ))}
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
                {environmentName(failure.environmentId)} — {l.failureReason[failure.reason]}
              </span>
              {result.partial && (
                <span className="block break-words text-fg-muted text-xs">{failure.message}</span>
              )}
            </ResultRow>
          ))}
        </ResultSection>
      )}

      {skipped.length > 0 && (
        <ResultSection heading={l.result.skippedHeading}>
          {skipped.map((entry) => (
            <li
              key={`${entry.environmentId}:${entry.resourceKey}:${entry.locationId ?? ''}`}
              className="text-fg-muted text-sm"
              data-testid="skipped-row"
            >
              {resourceKeyLabel(entry.resourceKey, l.kinds)} —{' '}
              {/* No location means a divergence kept everywhere: the row is about the
                  resource, and its machine is only a placeholder. */}
              {entry.locationId !== undefined && `${environmentName(entry.environmentId)} — `}
              {l.skipReason[entry.reason]}
            </li>
          ))}
        </ResultSection>
      )}
    </div>
  );
}
