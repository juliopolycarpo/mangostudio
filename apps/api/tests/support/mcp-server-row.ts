import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import type { McpServerSelect } from '../../src/db/types';

/** A stored stdio MCP server on the Local environment. */
export function makeMcpServerRow(overrides: Partial<McpServerSelect> = {}): McpServerSelect {
  return {
    id: 'server-1',
    userId: 'user-1',
    name: 'GitHub',
    slug: 'github',
    transport: 'stdio',
    environmentId: LOCAL_ENVIRONMENT_ID,
    command: 'uvx',
    argsJson: '[]',
    envJson: '{}',
    url: null,
    enabled: 1,
    timeoutMs: null,
    secretSlot: 'primary',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}
