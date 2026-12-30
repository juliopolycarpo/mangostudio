/**
 * The remembered half of first-run setup.
 *
 * Progress lives in the person's app settings, so it follows their account
 * rather than the browser they happened to start in. Every write addresses only
 * `profileSettings.<profile>.onboarding`, which is what keeps a settings tab
 * open in another window from carrying a stale copy of it back. The one other
 * field it can send is the recent-folder list, when a step chooses a folder.
 *
 * // Usage: const { state, update } = useOnboardingProgress();
 */

import {
  type AppSettingsPutBody,
  onboardingFor,
  onboardingPatch,
} from '@mangostudio/shared/app-settings';
import type { OnboardingState } from '@mangostudio/shared/onboarding';
import { DEFAULT_ONBOARDING_STATE } from '@mangostudio/shared/onboarding';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { updateAppSettings } from '@/features/settings/app/api';
import {
  appSettingsForWrite,
  appSettingsQueryOptions,
  appSettingsRevision,
  beginAppSettingsWrite,
} from '@/features/settings/app/queries';
import { withRecentWorkdir } from '@/lib/recent-workdirs';

export interface OnboardingProgress {
  readonly state: OnboardingState;
  /** True until the settings query has an answer; steps must not be judged before then. */
  readonly isLoading: boolean;
  readonly isSaving: boolean;
  readonly saveFailed: boolean;
  readonly update: (
    updater: (current: OnboardingState) => OnboardingState,
    options?: {
      /**
       * A folder on Local this step chose, for the picker's Recent list. Stored by
       * the same request, so the list and the progress cannot disagree.
       */
      readonly recentWorkdir?: string;
    }
  ) => Promise<void>;
  /** Back to "never started", without touching anything else the person owns. */
  readonly reset: () => Promise<void>;
}

export function useOnboardingProgress(): OnboardingProgress {
  const queryClient = useQueryClient();
  const settings = useQuery(appSettingsQueryOptions());

  const save = useMutation({
    mutationFn: ({
      patch,
      revision,
    }: {
      patch: AppSettingsPutBody;
      revision: string | undefined;
    }) => updateAppSettings(patch, revision),
    onMutate: () => ({ write: beginAppSettingsWrite(queryClient) }),
    onError: (error, _variables, context) => context?.write.reject(error),
    onSuccess: async (saved, _variables, context) => {
      await context.write.publish(saved);
    },
  });

  const { mutateAsync } = save;
  const update = useCallback(
    async (
      updater: (current: OnboardingState) => OnboardingState,
      { recentWorkdir }: { readonly recentWorkdir?: string } = {}
    ) => {
      // Read at call time rather than from the render that created this
      // callback, so a caller that awaits one write and then makes another
      // builds the second on what the first confirmed. Two writes started
      // *concurrently* can conflict: nothing is written to the cache
      // until the server answers, deliberately, because a record this one gates
      // navigation on must not be believed before it is stored. Callers that
      // can fire twice take `isSaving` and disable while one is open.
      const snapshot = await appSettingsForWrite(queryClient);
      const current = onboardingFor(snapshot);
      const next = updater(current);
      if (next === current) return;
      await mutateAsync({
        patch: {
          ...onboardingPatch(next),
          ...(recentWorkdir === undefined
            ? {}
            : { workspaceSettings: withRecentWorkdir(snapshot.workspaceSettings, recentWorkdir) }),
        },
        revision: appSettingsRevision(snapshot),
      });
    },
    [mutateAsync, queryClient]
  );

  const reset = useCallback(async () => {
    const snapshot = await appSettingsForWrite(queryClient);
    await mutateAsync({ patch: onboardingPatch(null), revision: appSettingsRevision(snapshot) });
  }, [mutateAsync, queryClient]);

  return {
    state: settings.data ? onboardingFor(settings.data) : DEFAULT_ONBOARDING_STATE,
    isLoading: settings.isPending,
    isSaving: save.isPending,
    saveFailed: save.isError,
    update,
    reset,
  };
}
