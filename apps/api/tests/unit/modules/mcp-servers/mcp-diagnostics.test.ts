import { describe, expect, it } from 'bun:test';

import type { McpToolDescriptor } from '@mangostudio/shared/mcp';

import {
  classifyMcpProbeError,
  collectMcpDiagnostics,
} from '../../../../src/modules/mcp-servers/application/mcp-diagnostics';
import type { McpServerRuntimeConfig } from '../../../../src/services/mcp/types';
import { makeMcpServerRow } from '../../../support/mcp-server-row';
import { makeMcpDiagnosticsDeps } from '../../../support/mocks/mcp-diagnostics-deps';

const tool = (name: string): McpToolDescriptor => ({ name, description: '', inputSchema: {} });

describe('collectMcpDiagnostics', () => {
  it('checks the stdio command on PATH without probing', async () => {
    let probed = false;
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow({ command: 'missing-bin' })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps({
        resolveCommandOnPath: (command) => command !== 'missing-bin',
        probeServer: () => {
          probed = true;
          return Promise.resolve({ ok: true, tools: [] });
        },
      })
    );

    expect(diag.servers[0]).toMatchObject({ commandPathStatus: 'not_found', transport: 'stdio' });
    expect(diag.servers[0]?.probe).toBeUndefined();
    expect(probed).toBe(false);
  });

  it('leaves commandPathStatus not_applicable for http servers', async () => {
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow({ transport: 'http', command: null, url: 'https://example.test/mcp' })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    expect(diag.servers[0]?.commandPathStatus).toBe('not_applicable');
  });

  it.each([
    [null, 'missing'],
    ['', 'missing'],
    ['   ', 'missing'],
  ] as const)('marks stdio command %p as %p', async (command, status) => {
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow({ command })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    expect(diag.servers[0]?.commandPathStatus).toBe(status);
  });

  it('marks a present stdio command as found when it resolves on PATH', async () => {
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow({ command: 'uvx' })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps({ resolveCommandOnPath: () => true })
    );

    expect(diag.servers[0]?.commandPathStatus).toBe('found');
  });

  it('does not resolve PATH for a missing stdio command', async () => {
    let resolved = false;
    await collectMcpDiagnostics(
      [makeMcpServerRow({ command: null })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps({
        resolveCommandOnPath: () => {
          resolved = true;
          return true;
        },
      })
    );

    expect(resolved).toBe(false);
  });

  it('skips the probe for stdio servers with a missing command', async () => {
    let probed = false;
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow({ command: '' })],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: () => {
          probed = true;
          return Promise.resolve({ ok: true, tools: [] });
        },
      })
    );

    expect(probed).toBe(false);
    expect(diag.servers[0]?.commandPathStatus).toBe('missing');
    expect(diag.servers[0]?.probe).toBeUndefined();
  });

  it('probes enabled servers and surfaces the tool count', async () => {
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow()],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: () => Promise.resolve({ ok: true, tools: [tool('a'), tool('b')] }),
      })
    );

    expect(diag.servers[0]?.probe).toMatchObject({ ok: true, toolCount: 2 });
  });

  it('skips the probe for disabled servers', async () => {
    let probed = false;
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow({ enabled: 0 })],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: () => {
          probed = true;
          return Promise.resolve({ ok: true, tools: [] });
        },
      })
    );

    expect(probed).toBe(false);
    expect(diag.servers[0]?.probe).toBeUndefined();
    expect(diag.servers[0]?.enabled).toBe(false);
  });

  it('carries the typed probe failure reason through', async () => {
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow()],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: () =>
          Promise.resolve({ ok: false, reason: 'spawn-enoent', detail: 'not found' }),
      })
    );

    expect(diag.servers[0]?.probe).toMatchObject({ ok: false, reason: 'spawn-enoent' });
  });

  it('records the running-server flag for the probe note', async () => {
    const diag = await collectMcpDiagnostics(
      [makeMcpServerRow()],
      { probe: true, serverRunning: true },
      makeMcpDiagnosticsDeps()
    );

    expect(diag.serverRunning).toBe(true);
    expect(diag.probed).toBe(true);
  });

  it('passes the row userId to the probe seam', async () => {
    const captured: Array<{ userId: string; config: McpServerRuntimeConfig }> = [];
    await collectMcpDiagnostics(
      [makeMcpServerRow({ userId: 'user-42' })],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: (userId, config) => {
          captured.push({ userId, config });
          return Promise.resolve({ ok: true, tools: [] });
        },
      })
    );

    expect(captured[0]?.userId).toBe('user-42');
    expect(captured[0]?.config).toMatchObject({ slug: 'github', transport: 'stdio' });
  });
});

describe('classifyMcpProbeError', () => {
  it.each([
    ['spawn uvx ENOENT', 'spawn-enoent'],
    ['connect ECONNREFUSED 127.0.0.1:8080', 'connection-refused'],
    ['HTTP 401 Unauthorized', 'auth'],
    ['server rejected: unsupported protocol version 2020-01-01', 'protocol'],
    ['MCP probe timed out after 10000ms', 'timeout'],
    ['something unexpected happened', 'unreachable'],
  ] as const)('classifies %p as %p', (message, reason) => {
    expect(classifyMcpProbeError(new Error(message)).reason).toBe(reason);
  });
});
