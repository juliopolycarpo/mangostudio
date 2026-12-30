/**
 * One kind tab: filters, the matrix, and the bulk action that turns a row
 * selection into a single propagation review.
 *
 * Six skills going to Cursor is one review, not six — the selection is the unit
 * of work, and the wizard opens once for the whole set.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import type { ResourceKind } from '@mangostudio/shared/library';
import { PROPAGATION_PREVIEW_MAX_RESOURCES } from '@mangostudio/shared/library/values';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { EnvironmentScopeNotice } from '@/features/environments/components/EnvironmentScopeNotice';
import { useEnvironmentScope } from '@/features/environments/use-environment-scope';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { cn } from '@/lib/utils';

import { useCandidateLocations } from '../hooks/use-candidate-locations';
import { useEnabledLocationIds } from '../hooks/use-enabled-location-ids';
import { useLibraryMatrix } from '../hooks/use-library-matrix';
import { libraryMessages } from '../library-i18n';
import { CoverageMatrix, MatrixLegend } from './CoverageMatrix';
import { InlineNote } from './InlineNote';
import { LibraryPageState } from './LibraryPageState';
import { LocationDiagnostics } from './LocationDiagnostics';
import { MatrixFilters } from './MatrixFilters';
import { PropagationWizard } from './PropagationWizard';
import { UnrecognisedEntries } from './UnrecognisedEntries';

export function MatrixPage({ kind }: { readonly kind: ResourceKind }) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;
  const scope = useEnvironmentScope();
  const isLocal = scope.environmentId === LOCAL_ENVIRONMENT_ID;
  const matrix = useLibraryMatrix(kind, scope.environmentId);
  const [wizardKeys, setWizardKeys] = useState<readonly string[] | null>(null);

  useEffect(() => {
    setWizardKeys(null);
  }, [scope.environmentId]);

  /**
   * Every enabled location storing this kind is previewed, not only the ones
   * the user might pick: the destination step needs the full list to say what a
   * location is blocked by, and a location absent from the preview cannot be
   * explained at all. Disabled locations are excluded — the API refuses them.
   */
  const candidates = useCandidateLocations(matrix.locations, kind);
  const enabledLocationIds = useEnabledLocationIds();

  if (scope.environment && !scope.permitsLibrary) {
    return (
      <EnvironmentScopeNotice
        environment={scope.environment}
        reason="not-permitted"
        surface="library"
      />
    );
  }

  if (matrix.isPending && matrix.resources.length === 0) {
    return <LibraryPageState variant="loading" />;
  }

  if (matrix.error && matrix.resources.length === 0) {
    return scope.environment && !scope.isConnected ? (
      <EnvironmentScopeNotice
        environment={scope.environment}
        reason="disconnected"
        surface="library"
      />
    ) : (
      <LibraryPageState variant="error" onRetry={matrix.refetch} />
    );
  }

  // An open wizard may hold a result with its Undo, so a dropped connection does not close it.
  if (!isLocal && scope.environment && !scope.isConnected && !wizardKeys) {
    return (
      <EnvironmentScopeNotice
        environment={scope.environment}
        reason="disconnected"
        surface="library"
      />
    );
  }

  const selectedCount = matrix.selected.size;
  const isOverLimit = selectedCount > PROPAGATION_PREVIEW_MAX_RESOURCES;

  return (
    <div className="space-y-4">
      <MatrixFilters
        filters={matrix.filters}
        targets={matrix.targets}
        locations={matrix.locations}
        enabledLocationIds={enabledLocationIds}
        onChange={matrix.setFilters}
      />

      {/* From `xl` the legend is not drawn, so with nothing selected this row has
          nothing in it and must not leave a gap of its own. */}
      <div
        className={cn(
          'flex flex-wrap items-center justify-between gap-2',
          selectedCount === 0 && 'xl:hidden'
        )}
      >
        <MatrixLegend />
        <div className="flex items-center gap-2">
          {selectedCount > 0 && (
            <>
              <span className="text-fg-muted text-xs" data-testid="selected-count">
                {formatMessage(l.matrix.selectedCount, { count: String(selectedCount) })}
              </span>
              <Button variant="subtle" size="sm" onClick={matrix.clearSelection}>
                {l.matrix.clearSelection}
              </Button>
              {isOverLimit && (
                <InlineNote tone="warning">
                  {formatMessage(l.matrix.selectionOverLimit, {
                    max: String(PROPAGATION_PREVIEW_MAX_RESOURCES),
                  })}
                </InlineNote>
              )}
              {candidates.isDetecting && (
                <span className="text-fg-muted text-xs" data-testid="detecting-agents">
                  {l.locationSettings.detecting}
                </span>
              )}
              <Button
                size="sm"
                onClick={() => setWizardKeys([...matrix.selected])}
                disabled={!candidates.isResolved || isOverLimit}
              >
                {l.matrix.propagate}
              </Button>
            </>
          )}
        </div>
      </div>

      {/*
        The matrix renders even with nothing in it. The column set is the answer
        to "which agents am I looking at", and it does not depend on which rows
        survived a filter — or on whether this machine has any resources at all.
      */}
      <CoverageMatrix
        groups={matrix.groups}
        targets={matrix.targets}
        locations={matrix.locations}
        selected={matrix.selected}
        onToggleSelected={matrix.toggleSelected}
        onToggleAll={matrix.toggleAllVisible}
        environmentId={scope.environmentId}
      />

      <LocationDiagnostics diagnostics={matrix.locationDiagnostics} />

      {matrix.resources.length === 0 && matrix.locationDiagnostics?.length === 0 ? (
        <LibraryPageState variant="empty" title={l.matrix.empty} hint={l.matrix.emptyHint} />
      ) : matrix.resources.length > 0 && matrix.visible.length === 0 ? (
        <LibraryPageState
          variant="empty"
          title={l.matrix.emptyFiltered}
          onRetry={matrix.clearFilters}
        />
      ) : null}

      <UnrecognisedEntries entries={matrix.unreadableEntries} locations={matrix.locations} />

      {wizardKeys && wizardKeys.length > 0 && (
        <PropagationWizard
          resourceKeys={wizardKeys}
          locationIds={candidates.locationIds}
          environmentId={scope.environmentId}
          // The selection stays: cancelling must not undo it, and clearing it removes the
          // button that opened the wizard, which gets the focus back.
          onClose={() => setWizardKeys(null)}
        />
      )}
    </div>
  );
}
