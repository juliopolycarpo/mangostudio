import { RemoteError } from '@mangostudio/protocol';

/** The shape an MCP failure reaches the hub in: classified by the runtime. */
export function mcpFailure(failure: 'timeout' | 'server_closed', message: string): RemoteError {
  return new RemoteError('INTERNAL', message, {
    kind: 'mcp_call',
    serverSlug: 'fixture',
    mcpFailure: failure,
  });
}
