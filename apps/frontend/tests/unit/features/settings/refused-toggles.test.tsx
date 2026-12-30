/**
 * A switch the server refused goes back to where it was. Without a word about
 * it, that looks like a click that missed, so each of these has to say so.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { McpServer } from '@mangostudio/shared/mcp';
import type { SkillDescriptor } from '@mangostudio/shared/skills';
import type { ToolSettingsDescriptor } from '@mangostudio/shared/tool-settings';
import userEvent from '@testing-library/user-event';

import { McpServerCard } from '../../../../src/features/settings/mcp/components/McpServerCard';
import { McpServerTools } from '../../../../src/features/settings/mcp/components/McpServerTools';
import { SkillRow } from '../../../../src/features/settings/skills/components/SkillRow';
import { SkillSourceToggles } from '../../../../src/features/settings/skills/components/SkillSourceToggles';
import { ToolSettingsRow } from '../../../../src/features/settings/tools/components/ToolSettingsRow';
import { fireEvent, render, screen } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();

const SERVER: McpServer = {
  id: 'server-1',
  name: 'Weather',
  slug: 'weather',
  transport: 'stdio',
  environmentId: 'local',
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
};

const SKILL: SkillDescriptor = {
  key: 'mango:gh',
  slug: 'gh',
  name: 'gh',
  description: 'GitHub CLI patterns.',
  source: 'mango',
  path: '/home/dev/.mango/skills/gh/SKILL.md',
  enabled: true,
  valid: true,
  shadowed: false,
};

const TOOL: ToolSettingsDescriptor = {
  name: 'clock',
  title: 'Clock',
  description: 'Tells the time.',
  category: 'system',
  enabled: true,
  canDisable: true,
  parameters: { timezone: 'UTC' },
  parameterDescriptors: [
    { name: 'timezone', label: 'Timezone', type: 'string', required: false, defaultValue: 'UTC' },
  ],
};

/** No `error` text in the body, so what shows is the surface's own message. */
const REFUSED = { status: 500, body: {} };

beforeEach(() => {
  scenario
    .respondWithJson('GET', '/api/environments', { body: [] })
    .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
    .respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } });
});

describe('a refused settings toggle', () => {
  it('is reported for an MCP server', async () => {
    scenario.respondWithJson('PUT', '/api/mcp/servers/server-1', REFUSED);
    render(<McpServerCard server={SERVER} onEdit={() => undefined} onDelete={() => undefined} />);

    await userEvent.click(screen.getByRole('switch'));

    expect(await screen.findByText(en.settings.mcp.failedToUpdate)).toBeInTheDocument();
  });

  it('is reported for a tool of an MCP server', async () => {
    scenario
      .respondWithJson('GET', '/api/mcp/servers/server-1/tools', {
        body: {
          tools: [
            { name: 'forecast', description: 'Weather ahead.', inputSchema: {}, enabled: true },
          ],
        },
      })
      .respondWithJson('PUT', '/api/settings/tools/mcp__weather__forecast', REFUSED);
    render(<McpServerTools server={SERVER} />);

    await userEvent.click(await screen.findByRole('switch', { name: 'forecast' }));

    expect(await screen.findByText(en.settings.tools.saveError)).toBeInTheDocument();
  });

  it('is reported for a skill', async () => {
    scenario.respondWithJson('PUT', '/api/settings/skills/mango%3Agh', REFUSED);
    render(<SkillRow descriptor={SKILL} />);

    await userEvent.click(screen.getByRole('switch', { name: 'gh' }));

    expect(await screen.findByText(en.settings.skills.saveError)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'gh' })).toBeChecked();
  });

  it('is reported for a skill source', async () => {
    scenario
      .respondWithJson('GET', '/api/settings/app', REFUSED)
      .respondWithJson('PUT', '/api/settings/app', REFUSED);
    const source = { enabled: false, exists: true, path: '/home/dev/.agents/skills' };
    render(<SkillSourceToggles sources={{ agents: source, claude: source }} />);

    await userEvent.click(
      screen.getByRole('switch', { name: en.settings.skills.sourceLabels.agents })
    );

    expect(await screen.findByText(en.settings.skills.saveError)).toBeInTheDocument();
  });

  it('is reported for a tool, and for a parameter of it', async () => {
    scenario.respondWithJson('PUT', '/api/settings/tools/clock', REFUSED);
    render(<ToolSettingsRow descriptor={TOOL} />);

    await userEvent.click(screen.getByRole('switch', { name: 'Clock' }));
    expect(await screen.findAllByText(en.settings.tools.saveError)).toHaveLength(1);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Europe/Lisbon' } });
    await screen.findByDisplayValue('UTC');
    expect(await screen.findAllByText(en.settings.tools.saveError)).toHaveLength(2);
  });
});
