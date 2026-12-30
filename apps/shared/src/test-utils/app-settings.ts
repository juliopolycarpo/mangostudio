import {
  type AppSettings,
  DEFAULT_PROFILE_SETTINGS,
  type LibraryLocationSettings,
  normalizeLibraryLocationSettings,
  type ProfileScopedSettings,
} from '../app-settings';
import { normalizeOnboardingState, type OnboardingState } from '../onboarding';
import { DEFAULT_PROFILE_ID, type ProfileId } from '../profiles';

/**
 * Return a copy of settings with library locations updated.
 *
 * Only the default profile is selectable today, so any other id is written there
 * rather than left as an orphan key.
 *
 * Builds a whole `AppSettings` value, which is what a fixture wants. A save
 * sends `libraryLocationsPatch` instead, because a full object would also
 * overwrite every sibling setting.
 *
 * // Usage: const settings = withLibraryLocations(DEFAULT_APP_SETTINGS, 'default', locations);
 */
export function withLibraryLocations(
  settings: AppSettings,
  _profileId: ProfileId,
  libraryLocations: LibraryLocationSettings
): AppSettings {
  return withDefaultProfileSettings(settings, (scoped) => ({
    ...scoped,
    libraryLocations: normalizeLibraryLocationSettings(libraryLocations),
  }));
}

/** Return a copy of settings with first-run progress updated in the default profile. */
export function withOnboarding(settings: AppSettings, onboarding: OnboardingState): AppSettings {
  return withDefaultProfileSettings(settings, (scoped) => ({
    ...scoped,
    onboarding: normalizeOnboardingState(onboarding),
  }));
}

/** Rewrite one field of the default profile's settings, keeping every other field it holds. */
function withDefaultProfileSettings(
  settings: AppSettings,
  update: (scoped: ProfileScopedSettings) => ProfileScopedSettings
): AppSettings {
  const current =
    settings.profileSettings[DEFAULT_PROFILE_ID] ?? DEFAULT_PROFILE_SETTINGS[DEFAULT_PROFILE_ID];

  return {
    ...settings,
    profileSettings: { ...settings.profileSettings, [DEFAULT_PROFILE_ID]: update(current) },
  };
}
