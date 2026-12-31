import { describe, expect, it } from 'bun:test';

import { collectMcpDoctorChecks } from '../../../src/cli/mcp-doctor-checks';
import { findCheckRow } from '../../support/doctor-check-row';
import { makeMcpServerRow } from '../../support/mcp-server-row';
import { makeMcpDiagnosticsDeps } from '../../support/mocks/mcp-diagnostics-deps';

describe('collectMcpDoctorChecks', () => {
  it('renders a base row and a passing PATH check', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow()],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    expect(findCheckRow(results, 'MCP github').detail).toBe('stdio, enabled');
    expect(findCheckRow(results, 'MCP github command').status).toBe('ok');
  });

  it('fails the PATH check when the command is missing on PATH', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow()],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps({ resolveCommandOnPath: () => false })
    );

    const command = findCheckRow(results, 'MCP github command');
    expect(command.status).toBe('fail');
    expect(command.detail).toContain('not found on PATH');
  });

  it('renders a failing probe with the typed reason detail', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow()],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: () =>
          Promise.resolve({
            ok: false,
            reason: 'connection-refused',
            detail: 'connection refused',
          }),
      })
    );

    const probe = findCheckRow(results, 'MCP github probe');
    expect(probe.status).toBe('fail');
    expect(probe.detail).toBe('connection refused');
  });

  it('adds a note when a server is running during a probe', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow()],
      { probe: true, serverRunning: true },
      makeMcpDiagnosticsDeps()
    );

    expect(findCheckRow(results, 'MCP probe').detail).toContain('MangoStudio server is running');
  });

  it('fails when an enabled stdio server has no command configured', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ command: null })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    const command = findCheckRow(results, 'MCP github command');
    expect(command.status).toBe('fail');
    expect(command.detail).toContain('stdio MCP servers require a command');
  });

  it('warns when a disabled stdio server has no command configured', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ command: '', enabled: 0 })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    const command = findCheckRow(results, 'MCP github command');
    expect(command.status).toBe('warn');
    expect(command.detail).toContain('server disabled');
  });

  it('omits a command row for http servers', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ transport: 'http', command: null, url: 'https://example.test/mcp' })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    expect(results.some((row) => row.label === 'MCP github command')).toBe(false);
  });

  it('does not probe stdio servers with a missing command', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ command: '   ' })],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps({
        probeServer: () => Promise.resolve({ ok: true, tools: [] }),
      })
    );

    expect(results.some((row) => row.label === 'MCP github probe')).toBe(false);
    expect(findCheckRow(results, 'MCP github command').status).toBe('fail');
  });

  it('marks a disabled server without a probe row', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ enabled: 0 })],
      { probe: true, serverRunning: false },
      makeMcpDiagnosticsDeps()
    );

    expect(findCheckRow(results, 'MCP github').detail).toBe('stdio, disabled');
    expect(results.some((row) => row.label === 'MCP github probe')).toBe(false);
  });

  it('warns (not fails) when a disabled server command is missing', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ enabled: 0 })],
      { probe: false, serverRunning: false },
      makeMcpDiagnosticsDeps({ resolveCommandOnPath: () => false })
    );

    const command = findCheckRow(results, 'MCP github command');
    expect(command.status).toBe('warn');
    expect(command.detail).toContain('server disabled');
  });

  it('omits the running-server note when no enabled server would be probed', async () => {
    const results = await collectMcpDoctorChecks(
      [makeMcpServerRow({ enabled: 0 })],
      { probe: true, serverRunning: true },
      makeMcpDiagnosticsDeps()
    );

    expect(results.some((row) => row.label === 'MCP probe')).toBe(false);
  });
});
