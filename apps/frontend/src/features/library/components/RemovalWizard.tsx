/**
 * The removal flow: choose which copies go → confirm → result, with the backup
 * handle and Undo.
 *
 * A separate wizard from propagation, not a mode of it. Propagation's decision
 * is "which content wins"; this one's is "which copies go", and a single wizard
 * meaning both is a wizard where the destructive path shares a confirm button
 * with the safe one.
 */

import type { Messages } from '@mangostudio/shared/i18n';
import type { LibraryLocationId, RemovalPreviewRequest } from '@mangostudio/shared/library';
import { useMemo } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { libraryMessages } from '@/features/library/library-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { resourceTitle } from '../format';
import { useRemoval } from '../hooks/use-removal';
import { useWizardEnvironments } from '../hooks/use-wizard-environments';
import {
  isEmptySelection,
  isIncompleteSelection,
  pendingAcknowledgements,
  type RemovalStep,
} from '../removal';
import { InlineNote } from './InlineNote';
import { LibraryPageState } from './LibraryPageState';
import { RemovalConfirmStep } from './RemovalConfirmStep';
import { RemovalLocationStep } from './RemovalLocationStep';
import { RemovalResultPanel } from './RemovalResultPanel';
import { WizardFrame } from './WizardFrame';

interface RemovalWizardProps {
  readonly resourceKeys: readonly string[];
  readonly locationIds: readonly LibraryLocationId[];
  /** Machine the wizard was opened on; it heads the list. */
  readonly environmentId?: string;
  readonly onClose: () => void;
}

const STEP_ORDER: readonly RemovalStep[] = ['locations', 'confirm', 'result'];

export function RemovalWizard({
  resourceKeys,
  locationIds,
  environmentId,
  onClose,
}: RemovalWizardProps) {
  const { t } = useI18n(libraryMessages);
  const l = t.library;

  /*
   * Every enabled machine, not just the one being viewed, because the last-copy
   * guard is only honest when it can see every copy: a resource still present on
   * another box is not about to disappear, and a scope that hid that machine
   * would ask for an acknowledgement that misstates what is happening.
   */
  const machines = useWizardEnvironments(environmentId);
  const { environmentIds, environmentName } = machines;

  const request = useMemo<RemovalPreviewRequest>(
    () => ({
      resourceKeys: [...resourceKeys],
      // Empty until the machine list loads: `environmentIds` below only
      // reflects the full machine set once it does, and a preview taken
      // before that would let an apply through having seen just this machine —
      // exactly what the last-copy guard above depends on not happening.
      locationIds: machines.status === 'ready' ? [...locationIds] : [],
      environmentIds: [...environmentIds],
    }),
    [resourceKeys, locationIds, environmentIds, machines.status]
  );
  const wizard = useRemoval(request);
  const preview = wizard.preview;

  const pendingAcks = useMemo(
    () => (preview ? pendingAcknowledgements(preview, wizard.draft) : []),
    [preview, wizard.draft]
  );
  const nothingSelected = preview ? isEmptySelection(preview, wizard.draft) : true;
  const incompleteSelection = preview ? isIncompleteSelection(preview, wizard.draft) : false;

  const stepIndex = STEP_ORDER.indexOf(wizard.step);
  const title =
    resourceKeys.length === 1
      ? resourceTitle(l.removal.titleOne, l.kindsInline, resourceKeys[0])
      : formatMessage(l.removal.title, { count: String(resourceKeys.length) });

  const hasLocations = locationIds.length > 0;
  // A rejected apply leaves the draft aimed at a preview the server has already
  // refused. Until a fresh one arrives — which clears both flags — the button
  // can only reproduce the same rejection, so it stays out of reach and the
  // banner's "Preview again" is the only way forward.
  const canRemove =
    pendingAcks.length === 0 &&
    !nothingSelected &&
    !incompleteSelection &&
    !wizard.isApplying &&
    !wizard.isStale &&
    !wizard.needsLastCopyReview;

  // The apply and each undo answer here and nowhere else, so the dialog stays for them.
  const isWriting = wizard.isApplying || wizard.backupUndo.isPending;

  return (
    <WizardFrame
      testId="removal-wizard"
      title={title}
      steps={STEP_ORDER.map((step) => stepLabel(l, step))}
      stepIndex={stepIndex}
      onClose={onClose}
      busy={isWriting}
      notes={
        <>
          {wizard.step === 'confirm' && pendingAcks.length > 0 && (
            <InlineNote tone="warning" data-testid="acknowledge-required">
              {l.removal.acknowledgeRequired}
            </InlineNote>
          )}
          {nothingSelected && wizard.step !== 'result' && (
            <InlineNote tone="warning" data-testid="nothing-selected">
              {l.removal.nothingSelected}
            </InlineNote>
          )}
          {incompleteSelection && wizard.step !== 'result' && (
            <InlineNote tone="warning" data-testid="incomplete-selection">
              {l.removal.incompleteSelection}
            </InlineNote>
          )}
          {wizard.applyError !== null && wizard.applyError !== undefined && (
            <InlineNote tone="danger">{l.removal.applyError}</InlineNote>
          )}
        </>
      }
      actions={
        <>
          {/* Every step until the result offers Cancel, so the footer is always
              the way out; Back joins it once there is a step to go back to. */}
          {wizard.step !== 'result' && (
            <Button variant="secondary" onClick={onClose} disabled={isWriting}>
              {l.wizard.cancel}
            </Button>
          )}
          {wizard.step !== 'result' && stepIndex > 0 && (
            <Button
              variant="secondary"
              onClick={() => wizard.setStep(STEP_ORDER[stepIndex - 1])}
              disabled={isWriting}
            >
              {l.wizard.back}
            </Button>
          )}
          {wizard.step === 'result' ? (
            <Button onClick={onClose} disabled={isWriting}>
              {l.result.done}
            </Button>
          ) : wizard.step === 'confirm' ? (
            <Button
              variant="danger"
              onClick={wizard.apply}
              disabled={!canRemove}
              loading={wizard.isApplying}
              data-testid="remove-button"
            >
              {wizard.isApplying ? l.removal.removing : l.removal.remove}
            </Button>
          ) : (
            <Button
              onClick={() => wizard.setStep(STEP_ORDER[stepIndex + 1])}
              disabled={nothingSelected || incompleteSelection}
              data-testid="continue-button"
            >
              {l.wizard.continue}
            </Button>
          )}
        </>
      }
    >
      {wizard.isStale && (
        <Callout
          tone="danger"
          title={l.removal.stale}
          data-testid="stale-preview"
          action={
            <Button variant="secondary" size="sm" onClick={wizard.repreview}>
              {l.wizard.restale}
            </Button>
          }
        />
      )}
      {wizard.needsLastCopyReview && (
        <Callout
          tone="danger"
          title={l.removal.lastCopyRefused}
          data-testid="last-copy-refused"
          action={
            <Button variant="secondary" size="sm" onClick={wizard.repreview}>
              {l.wizard.restale}
            </Button>
          }
        />
      )}

      {/*
        The result panel is checked before any preview state. Removing the
        last copy of a resource makes the next preview 404 — the resource is
        gone — and the apply invalidates the library keys, so gating the
        panel on a healthy preview would replace the backup id and Undo with
        an error exactly when they are the only way back.
      */}
      {wizard.step === 'result' ? (
        <RemovalResultPanel
          environmentName={environmentName}
          result={wizard.result}
          backupUndo={wizard.backupUndo}
        />
      ) : !hasLocations ? (
        <LibraryPageState
          variant="empty"
          title={l.removal.noLocations}
          hint={l.removal.noLocationsHint}
        />
      ) : machines.status === 'error' ? (
        <LibraryPageState
          variant="error"
          title={l.wizard.environmentsError}
          onRetry={machines.refetch}
        />
      ) : machines.status === 'loading' || (wizard.isPreviewing && !preview) ? (
        // The preview is held back until the machine list resolves, so
        // `isPreviewing` alone would read as a failed preview until then.
        <LibraryPageState variant="loading" />
      ) : wizard.previewError || !preview ? (
        <LibraryPageState
          variant="error"
          title={l.removal.previewError}
          onRetry={wizard.repreview}
        />
      ) : wizard.step === 'locations' ? (
        <RemovalLocationStep
          environmentName={environmentName}
          preview={preview}
          draft={wizard.draft}
          onToggle={wizard.toggleLocation}
        />
      ) : (
        <RemovalConfirmStep
          environmentName={environmentName}
          preview={preview}
          draft={wizard.draft}
          onToggleAcknowledgement={wizard.toggleAcknowledgement}
        />
      )}
    </WizardFrame>
  );
}

function stepLabel(l: Messages['library'], step: RemovalStep): string {
  switch (step) {
    case 'locations':
      return l.removal.stepLocations;
    case 'confirm':
      return l.removal.stepConfirm;
    default:
      return l.wizard.stepResult;
  }
}
