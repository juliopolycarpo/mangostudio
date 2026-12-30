import { describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { McpServer } from '@mangostudio/shared/mcp';
import userEvent from '@testing-library/user-event';

import { McpSettingsPage } from '../../../../src/features/settings/mcp/components/McpSettingsPage';
import { formatMessage } from '../../../../src/lib/i18n-format';
import { render, screen, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const labels = en.settings.mcp;
const SERVER: McpServer = {
  id: 'srv-1',
  name: 'Docs',
  slug: 'docs',
  transport: 'http',
  environmentId: 'local',
  command: null,
  args: [],
  env: {},
  secretEnvNames: [],
  url: 'https://docs.example.test/mcp',
  headerNames: ['Authorization'],
  enabled: true,
  timeoutMs: null,
  status: 'disconnected',
  createdAt: 1,
  updatedAt: 1,
  revision: '"1"',
};

describe('deleting an MCP server', () => {
  const scenario = installFetchScenario();

  it.each([
    [
      'which credentials the keychain kept',
      { place: 'keychain', entries: ['mcp-headers:srv-1'] },
      formatMessage(labels.secretsLeft.keychain, { entries: 'mcp-headers:srv-1' }),
    ],
    [
      'only where to look when nobody knows whether there was a credential',
      { place: 'keychain', entries: ['mcp-headers:srv-1'], unconfirmed: true },
      formatMessage(labels.secretsLeft.unconfirmed, { entries: 'mcp-headers:srv-1' }),
    ],
    ['only that it is done when nothing is left', undefined, labels.deleteSuccess],
  ])('says %s', async (_what, secretsLeft, message) => {
    scenario
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [SERVER] } })
      .respondWithJson('DELETE', '/api/mcp/servers/srv-1', { body: { ok: true, secretsLeft } });
    const user = userEvent.setup();
    render(<McpSettingsPage />);

    await user.click(
      await screen.findByRole('button', {
        name: formatMessage(labels.moreActions, { name: 'Docs' }),
      })
    );
    await user.click(await screen.findByRole('menuitem', { name: labels.deleteServer }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: labels.deleteServer }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    if (secretsLeft) expect(screen.queryByText(labels.deleteSuccess)).not.toBeInTheDocument();
  });
});
