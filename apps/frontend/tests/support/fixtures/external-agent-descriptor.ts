import {
  type ExternalAgentDescriptor,
  NO_EXTERNAL_AGENT_CAPABILITIES,
} from '@mangostudio/shared/external-agents';

/**
 * An installed, signed-in Codex on the local machine: a runner that can host a
 * turn, with no optional capability. Name only what the test turns on.
 *
 * @example
 * externalAgentDescriptor({ targetId: 'claude', authState: 'signed-out' });
 */
export function externalAgentDescriptor(
  overrides: Partial<ExternalAgentDescriptor> = {}
): ExternalAgentDescriptor {
  return {
    targetId: 'codex',
    environmentId: 'local',
    installed: true,
    authState: 'signed-in',
    capabilities: NO_EXTERNAL_AGENT_CAPABILITIES,
    supportedConfigurations: [],
    ...overrides,
  };
}
