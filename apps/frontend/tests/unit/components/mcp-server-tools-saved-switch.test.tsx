/**
 * The tool switches of a server the tool settings list leaves out, because it is
 * off or did not answer in time: they show the saved value and can change it.
 */
import { describe, expect, it } from 'bun:test';

import type { McpServer } from '@mangostudio/shared/mcp';
import userEvent from '@testing-library/user-event';

import { McpServerTools } from '../../../src/features/settings/mcp/components/McpServerTools';
import { render, screen, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const SERVER = { id: 'srv-off', slug: 'weather', name: 'Weather', enabled: false } as McpServer;

describe('MCP server tool switches', () => {
  const fetchScenario = installFetchScenario();

  it('shows a tool saved as off, and turns it on and off again', async () => {
    const descriptor = (enabled: boolean) => ({
      name: 'mcp__weather__forecast',
      title: 'Weather: forecast',
      description: '',
      category: 'mcp',
      enabled,
      canDisable: true,
      parameters: {},
      parameterDescriptors: [],
    });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } });
    fetchScenario.respondWithJson('GET', '/api/mcp/servers/srv-off/tools', {
      body: { tools: [{ name: 'forecast', description: '', inputSchema: {}, enabled: false }] },
    });
    const sent = () =>
      fetchScenario.fetchMock.mock.calls
        .filter(([, init]) => init?.method === 'PUT')
        .map(([, init]) => JSON.parse(init?.body as string) as unknown);
    const user = userEvent.setup();
    render(<McpServerTools server={SERVER} />);
    const toggle = await screen.findByRole('switch', { name: 'forecast' });
    expect(toggle).not.toBeChecked();

    fetchScenario.respondWithJson('PUT', '/api/settings/tools/mcp__weather__forecast', {
      body: descriptor(true),
    });
    await user.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());

    fetchScenario.respondWithJson('PUT', '/api/settings/tools/mcp__weather__forecast', {
      body: descriptor(false),
    });
    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(sent()).toEqual([{ enabled: true }, { enabled: false }]);
  });
});
