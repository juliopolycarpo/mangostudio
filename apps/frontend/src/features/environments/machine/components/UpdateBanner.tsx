/**
 * "A newer MangoStudio is available", mounted once above every authenticated
 * page. Reads the same status the machine page's update card does, so the
 * banner and the card never disagree about what the hub can do about it.
 *
 * Dismissal is per version, not per session: `readDismissedUpdateVersion`
 * only suppresses the exact `latestVersion` a reader already dismissed, so a
 * release after that reopens the banner on its own.
 *
 * Most page loads have no update to announce, so what the banner shows is a
 * chunk of its own, fetched once there is one. It appears a moment after the
 * page either way, because the answer is a request of its own. A chunk that
 * cannot be fetched leaves the banner out until the next page load: nobody
 * asked for it, the machine page says the same, and a hub that was upgraded
 * under the tab gets its own notice (`StaleBuildNotice`).
 */

import { Suspense, useState } from 'react';

import { LazyChunkBoundary } from '@/components/layout/LazyChunkBoundary';
import { retryableLazy } from '@/lib/retryable-lazy';

import { useMachineUpdate } from '../queries';
import { dismissUpdateVersion, readDismissedUpdateVersion } from '../update-dismissal';
import type { UpdateNoticeProps } from './UpdateNotice';

const updateNotice = retryableLazy<UpdateNoticeProps>(() =>
  import('./UpdateNotice').then((module) => ({ default: module.UpdateNotice }))
);

export function UpdateBanner() {
  const { data } = useMachineUpdate();
  // Local only: dismissing does not need the query to refetch, it only needs
  // this render to stop showing the banner for the version already stored.
  // Keyed on the version, not a boolean — the query can refetch a newer
  // release into the same mount, and that one has not been dismissed.
  const [dismissedLocally, setDismissedLocally] = useState<string | null>(null);

  if (!data?.check?.updateAvailable || !data.check.latestVersion) return null;
  const latestVersion = data.check.latestVersion;
  if (dismissedLocally === latestVersion) return null;
  if (readDismissedUpdateVersion() === latestVersion) return null;

  const handleDismiss = () => {
    dismissUpdateVersion(latestVersion);
    setDismissedLocally(latestVersion);
  };

  return (
    <LazyChunkBoundary onRetry={updateNotice.reset} renderFailure={() => null}>
      <Suspense fallback={null}>
        <updateNotice.Component
          status={data}
          currentVersion={data.check.currentVersion}
          latestVersion={latestVersion}
          onDismiss={handleDismiss}
        />
      </Suspense>
    </LazyChunkBoundary>
  );
}
