/** The machines a library wizard works across, and whether that list is known yet. */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import { useMemo } from 'react';

import { useEnvironmentEntitiesQuery } from '@/features/environments/queries';

const EMPTY_ENVIRONMENTS = [] as const;

export interface WizardEnvironments {
  /** Machine the wizard was opened on. */
  readonly scopeEnvironmentId: string;
  /**
   * That machine first, then every other enabled one.
   *
   * Disabled machines are left out entirely: they are configuration the user has
   * switched off, not a machine that happens to be unreachable, and the two need
   * different answers.
   */
  readonly environmentIds: readonly string[];
  readonly environmentName: (environmentId: string) => string;
  /**
   * Until this is `ready`, `environmentIds` holds the opening machine alone, so
   * a preview must wait for it.
   */
  readonly status: 'loading' | 'error' | 'ready';
  readonly refetch: () => void;
}

export function useWizardEnvironments(environmentId?: string): WizardEnvironments {
  const { data, isError, refetch } = useEnvironmentEntitiesQuery();
  const environments = data ?? EMPTY_ENVIRONMENTS;
  const scopeEnvironmentId = environmentId ?? LOCAL_ENVIRONMENT_ID;

  const environmentIds = useMemo(() => {
    const ids = [scopeEnvironmentId];
    for (const environment of environments) {
      if (environment.enabled && !ids.includes(environment.id)) ids.push(environment.id);
    }
    return ids;
  }, [environments, scopeEnvironmentId]);

  const environmentName = useMemo(() => {
    const names = new Map(environments.map((environment) => [environment.id, environment.name]));
    return (id: string) => names.get(id) ?? id;
  }, [environments]);

  return {
    scopeEnvironmentId,
    environmentIds,
    environmentName,
    // A list that loaded once stays usable when a later refresh of it fails.
    status: data ? 'ready' : isError ? 'error' : 'loading',
    refetch: () => void refetch(),
  };
}
