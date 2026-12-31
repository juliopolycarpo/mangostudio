import type { McpDiagnosticsDeps } from '../../../src/modules/mcp-servers/application/mcp-diagnostics';

/** MCP diagnostics dependencies where every command resolves and every probe succeeds. */
export function makeMcpDiagnosticsDeps(
  overrides: Partial<McpDiagnosticsDeps> = {}
): McpDiagnosticsDeps {
  return {
    resolveCommandOnPath: () => true,
    probeServer: () => Promise.resolve({ ok: true, tools: [] }),
    ...overrides,
  };
}
