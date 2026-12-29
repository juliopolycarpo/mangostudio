/**
 * Keeps an editor's unsaved work from being left behind without a question.
 *
 * Mounted only while there is such work. Any move to another path, the browser's
 * back button included, waits for the answer in a confirm dialog, and a reload
 * or a closed tab gets the browser's own prompt. Needs a router around it.
 *
 * // Usage:
 * {isDirty && <UnsavedChangesGuard />}
 */

import { useBlocker } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';

export function UnsavedChangesGuard() {
  const { t } = useI18n(settingsMessages);
  const labels = t.settings.agents;
  const [isAsking, setAsking] = useState(false);
  /** Settles the navigation that is waiting: `true` keeps the page, `false` leaves it. */
  const pending = useRef<((stay: boolean) => void) | null>(null);

  const shouldBlockFn = useCallback(
    ({
      current,
      next,
    }: {
      current: { readonly pathname: string };
      next: { readonly pathname: string };
    }) => {
      // The same page with another search keeps the editor, and its text.
      if (current.pathname === next.pathname) return false;
      // One question at a time: a second move while it is open stays put.
      if (pending.current) return true;
      setAsking(true);
      return new Promise<boolean>((resolve) => {
        pending.current = resolve;
      });
    },
    []
  );
  useBlocker({ shouldBlockFn });

  // Unmounted while a move waits means the work was saved meanwhile: let it go on.
  useEffect(() => () => pending.current?.(false), []);

  const answer = (stay: boolean) => {
    pending.current?.(stay);
    pending.current = null;
    setAsking(false);
  };

  if (!isAsking) return null;
  return (
    <ConfirmDialog
      title={labels.confirmResetTitle}
      description={labels.confirmResetDescription}
      confirmLabel={labels.confirmReset}
      cancelLabel={labels.cancel}
      onConfirm={() => answer(false)}
      onCancel={() => answer(true)}
    />
  );
}
