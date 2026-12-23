/**
 * The environment probes `env` and `doctor` read, bound to this machine.
 */

import type {
  AgentCliStatus,
  RuntimeStatus,
  VersionManagerStatus,
} from '@mangostudio/shared/environments';

import {
  environmentProbingService,
  LOCAL_PROBE_SCOPE,
  type ProbeOptions,
} from '../modules/environments/application/probing-service';

export interface EnvironmentProbes {
  readonly listRuntimes: (options?: ProbeOptions) => Promise<RuntimeStatus[]>;
  readonly listVersionManagers: (options?: ProbeOptions) => Promise<VersionManagerStatus[]>;
  readonly listAgents: (options?: ProbeOptions) => Promise<AgentCliStatus[]>;
}

/** The probes both commands use unless a test injects its own. // Usage: await localEnvironmentProbes.listRuntimes() */
export const localEnvironmentProbes: EnvironmentProbes = {
  listRuntimes: (options) =>
    environmentProbingService.listRuntimeStatuses(LOCAL_PROBE_SCOPE, options),
  listVersionManagers: (options) =>
    environmentProbingService.listVersionManagerStatuses(LOCAL_PROBE_SCOPE, options),
  listAgents: (options) =>
    environmentProbingService.listAgentCliStatuses(LOCAL_PROBE_SCOPE, options),
};
