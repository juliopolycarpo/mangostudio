import { type ReactNode, useEffect } from 'react';

import { claimTabForAccount } from '@/lib/tab-account';

import { StartupSpinner } from './StartupSpinner';

interface AccountGateProps {
  /** The signed-in user, or undefined while nobody is. */
  readonly userId: string | undefined;
  /** Loads the page again. A prop so a test can observe it. */
  readonly reloadPage?: () => void;
  readonly children: ReactNode;
}

const reloadWindow = () => window.location.reload();

/**
 * Wraps the whole router so that a tab which has shown one account never renders
 * for another: it shows the startup spinner and reloads instead. Signing out, an
 * expired session and the same user signing back in all pass through, so that user
 * keeps the cache and any unsent draft.
 *
 * @example
 * <AccountGate userId={session?.user?.id}><RouterProvider router={router} /></AccountGate>
 */
export function AccountGate({ userId, reloadPage = reloadWindow, children }: AccountGateProps) {
  const isOtherAccount = userId !== undefined && !claimTabForAccount(userId);

  useEffect(() => {
    if (isOtherAccount) reloadPage();
  }, [isOtherAccount, reloadPage]);

  return isOtherAccount ? <StartupSpinner /> : children;
}
