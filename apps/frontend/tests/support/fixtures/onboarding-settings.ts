import { DEFAULT_APP_SETTINGS, onboardingFor } from '@mangostudio/shared/app-settings';

/** The default app settings with the given fields of the default profile's onboarding replaced. */
export function settingsWith(onboarding: Record<string, unknown>) {
  return {
    ...DEFAULT_APP_SETTINGS,
    profileSettings: {
      default: {
        ...DEFAULT_APP_SETTINGS.profileSettings.default,
        onboarding: { ...onboardingFor(DEFAULT_APP_SETTINGS), ...onboarding },
      },
    },
  };
}
