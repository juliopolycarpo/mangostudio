import type { Environment } from '@mangostudio/shared/environments';

/**
 * The hub's own machine as `GET /api/environments` lists it: virtual, connected
 * and without a manifest. Name only what the test turns on.
 *
 * @example
 * localEnvironment({ status: { state: 'disconnected' } });
 */
export function localEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: 'local',
    name: 'Local',
    transportKind: 'in-process',
    config: {},
    enabled: true,
    allowInstalls: false,
    virtual: true,
    createdAt: null,
    updatedAt: null,
    status: { state: 'connected' },
    ...overrides,
  };
}
