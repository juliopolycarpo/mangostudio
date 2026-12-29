/**
 * "Dismissed until a newer version shows up" for the update banner.
 *
 * Not "dismissed forever": storing the version the reader dismissed, rather
 * than a boolean, means a later release re-opens the banner on its own. A
 * plain string comparison is enough — a re-dismiss overwrites the stored
 * value, so the only thing that ever suppresses the banner is the exact
 * version already dismissed, never an ordering question.
 */

import { readBrowserStorage, writeBrowserStorage } from '@/lib/browser-storage';

const UPDATE_DISMISSED_KEY = 'mangostudio:update-dismissed';

export function readDismissedUpdateVersion(): string | null {
  return readBrowserStorage('localStorage', UPDATE_DISMISSED_KEY);
}

export function dismissUpdateVersion(version: string): void {
  writeBrowserStorage('localStorage', UPDATE_DISMISSED_KEY, version);
}
