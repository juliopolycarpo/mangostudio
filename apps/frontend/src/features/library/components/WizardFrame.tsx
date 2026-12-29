/**
 * What both library wizards add to a `Dialog`: a step indicator under the title
 * and a footer that keeps one shape on every step.
 *
 * The footer keeps the primary action where it was: notes (why Continue is out
 * of reach, what failed) on the left, on a row of their own on a narrow screen,
 * the actions right-aligned at natural width
 * — the quiet ones first, the primary last. There is no close button on the
 * title line: every step's footer already has a way out (Cancel, or Done once
 * the work is finished), and the title-line X is for a dialog with no Cancel.
 * Escape and a click on the backdrop close the wizard the same way. While `busy`
 * neither does, and the caller disables the buttons that would leave.
 *
 * // Usage:
 * <WizardFrame testId="…" title={title} steps={labels} stepIndex={i} … actions={<Button>…</Button>}>…</WizardFrame>
 */

import type { ReactNode } from 'react';

import { Dialog } from '@/components/ui/Dialog';
import { cn } from '@/lib/utils';

interface WizardFrameProps {
  readonly testId: string;
  readonly title: string;
  /** One label per step, in order. */
  readonly steps: readonly string[];
  readonly stepIndex: number;
  readonly onClose: () => void;
  /** A write is in flight, and only this dialog will say what it did. */
  readonly busy?: boolean;
  /** Reasons and errors, left of the actions. */
  readonly notes?: ReactNode;
  /** The footer buttons: Cancel (or Done) and Back first, the primary last. */
  readonly actions: ReactNode;
  readonly children: ReactNode;
}

export function WizardFrame({
  testId,
  title,
  steps,
  stepIndex,
  onClose,
  busy,
  notes,
  actions,
  children,
}: WizardFrameProps) {
  return (
    <Dialog
      size="lg"
      step={stepIndex}
      testId={testId}
      title={title}
      truncateTitle
      onClose={onClose}
      closeDisabled={busy}
      // One segment per step: finished in the control line, the current one
      // in the accent, the rest in the hairline — the same bar the machine
      // onboarding draws, with the step's name under it.
      toolbar={
        <ol className="flex list-none gap-2" aria-label={title}>
          {steps.map((label, index) => (
            <li
              key={label}
              aria-current={index === stepIndex ? 'step' : undefined}
              className="min-w-0 flex-1 space-y-1.5"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'block h-1 rounded-full',
                  index < stepIndex
                    ? 'bg-stroke-strong'
                    : index === stepIndex
                      ? 'bg-accent'
                      : 'bg-stroke'
                )}
              />
              <span
                className={cn(
                  'block truncate text-xs',
                  index === stepIndex ? 'font-medium text-fg' : 'text-fg-muted'
                )}
              >
                {label}
              </span>
            </li>
          ))}
        </ol>
      }
      footer={
        <>
          <div className="min-w-0 basis-full space-y-1 empty:hidden sm:flex-1 sm:basis-0">
            {notes}
          </div>
          <div className="ml-auto flex items-center gap-2">{actions}</div>
        </>
      }
    >
      {children}
    </Dialog>
  );
}
