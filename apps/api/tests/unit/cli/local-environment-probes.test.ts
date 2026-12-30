import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { localEnvironmentProbes } from '../../../src/cli/local-environment-probes';
import {
  environmentProbingService,
  LOCAL_PROBE_SCOPE,
} from '../../../src/modules/environments/application/probing-service';

const spies = [
  spyOn(environmentProbingService, 'listRuntimeStatuses').mockResolvedValue([]),
  spyOn(environmentProbingService, 'listVersionManagerStatuses').mockResolvedValue([]),
  spyOn(environmentProbingService, 'listAgentCliStatuses').mockResolvedValue([]),
] as const;

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

describe('localEnvironmentProbes', () => {
  it('asks each probe about this machine and passes the options on', async () => {
    const options = { force: true };
    await localEnvironmentProbes.listRuntimes(options);
    await localEnvironmentProbes.listVersionManagers(options);
    await localEnvironmentProbes.listAgents(options);

    for (const spy of spies) expect(spy.mock.calls).toEqual([[LOCAL_PROBE_SCOPE, options]]);
  });
});
