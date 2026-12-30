import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import type { McpServer } from '@mangostudio/shared/mcp';

/**
 * A connected stdio MCP server named Weather.
 * // Usage: mcpServer({ enabled: false })
 */
export function mcpServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: 'server-1',
    name: 'Weather',
    slug: 'weather',
    transport: 'stdio',
    environmentId: LOCAL_ENVIRONMENT_ID,
    command: 'bunx',
    args: ['weather-mcp'],
    env: {},
    secretEnvNames: [],
    url: null,
    headerNames: [],
    enabled: true,
    timeoutMs: null,
    status: 'connected',
    createdAt: 1,
    updatedAt: 1,
    revision: '"1"',
    ...overrides,
  };
}
