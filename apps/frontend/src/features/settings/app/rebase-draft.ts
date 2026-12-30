import type { AppSettings } from '@mangostudio/shared/app-settings';

import { rebaseDraft } from '@/lib/rebase-draft';

/**
 * Lays the fields a user edited, and has not saved yet, back over a freshly
 * fetched copy of the settings.
 *
 * Auto-save builds each edit on the cache, so a refetch that replaces the cache
 * mid-burst would otherwise throw the unsent fields away: the UI would show
 * them reverting, and the next keystroke would build its patch from the
 * fetched value alone. "Edited" means the field differs between `base` (the
 * settings the burst started from) and `draft` (where the burst has got to).
 * A field is the unit one surface owns and sends whole, so the comparison is
 * per top-level field, the same granularity as the PUT patch. Fields nobody
 * here touched keep the fetched value, which is how another tab's write to a
 * different field survives.
 *
 * `profileSettings` is never rebased: the settings screen's patch excludes it
 * (see `appSettingsPatchExcludingProfiles`), so its owner is another surface.
 *
 * @example
 * const next = rebaseAppSettingsDraft(burstStart, draft, refetched);
 */
export function rebaseAppSettingsDraft(
  base: AppSettings,
  draft: AppSettings,
  fetched: AppSettings
): AppSettings {
  return { ...rebaseDraft(base, draft, fetched), profileSettings: fetched.profileSettings };
}
