/**
 * The tool allowlist of an agent in Settings → Agents when it names `*` (every
 * tool) or a server wildcard: what is ticked, and what each click saves.
 */
import { describe, expect, it } from 'bun:test';

import userEvent from '@testing-library/user-event';

import { AgentSettingsPage } from '../../../src/features/settings/agents/components/AgentSettingsPage';
import { screen, waitFor } from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const ALL_TOOLS = 'All tools, including ones added later';

function tool(name: string, title: string) {
  return {
    name,
    title,
    description: '',
    category: 'system',
    enabled: true,
    canDisable: true,
    parameters: {},
    parameterDescriptors: [],
  };
}

const TOOLS = {
  tools: [
    tool('read_file', 'Read File'),
    tool('mcp__srv__ping', 'Server: ping'),
    tool('mcp__srv__pong', 'Server: pong'),
  ],
};
const TOOL_BOXES = [/read_file/, /Server: ping/, /Server: pong/];

function defaultAgent(toolNames: string[]) {
  return {
    id: 'default',
    name: 'Default',
    description: 'Default task agent.',
    kind: 'builtin',
    role: 'both',
    source: { type: 'builtin' },
    systemPrompt: '',
    toolNames,
    toolsEnabled: true,
    subagentIds: [],
    metadata: {},
  };
}

describe('agent tool allowlist', () => {
  const fetchScenario = installFetchScenario();

  async function openDefaultAgent(toolNames: string[]) {
    fetchScenario.respondWithJson('GET', '/api/settings/agents', {
      body: { agents: [defaultAgent(toolNames)] },
    });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS });
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/default', {
      body: defaultAgent(toolNames),
    });
    const user = userEvent.setup();
    await renderWithRouter(<AgentSettingsPage />);
    await user.click(await screen.findByRole('radio', { name: /default/i }));
    await screen.findByRole('checkbox', { name: /read_file/ });

    const box = (name: string | RegExp) => screen.getByRole('checkbox', { name });
    const save = async () => {
      await user.click(screen.getByRole('button', { name: 'Save' }));
      const sent = () =>
        fetchScenario.fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')?.[1]?.body;
      await waitFor(() => expect(sent()).toBeDefined());
      return (JSON.parse(sent() as string) as { toolNames: string[] }).toolNames;
    };
    return { user, box, save };
  }

  const saveButton = () => screen.getByRole('button', { name: 'Save' });

  it('shows every tool ticked, and ticking an unticked one again restores all tools', async () => {
    const { user, box } = await openDefaultAgent(['*']);
    for (const name of [ALL_TOOLS, ...TOOL_BOXES]) expect(box(name)).toBeChecked();

    await user.click(box(/Server: ping/));
    expect(box(/Server: ping/)).not.toBeChecked();
    expect(box(/Server: pong/)).toBeChecked();
    expect(box(ALL_TOOLS)).not.toBeChecked();
    expect(saveButton()).toBeEnabled();

    await user.click(box(/Server: ping/));
    expect(box(ALL_TOOLS)).toBeChecked();
    // Back to what is stored, so there is nothing to save.
    expect(saveButton()).toBeDisabled();
  });

  it('saves the other listed tools once one is unticked', async () => {
    const { user, box, save } = await openDefaultAgent(['*']);

    await user.click(box(/Server: ping/));

    expect(await save()).toEqual(['read_file', 'mcp__srv__pong']);
  });

  it('brings back all tools on reset', async () => {
    const { user, box } = await openDefaultAgent(['*']);
    await user.click(box(/read_file/));

    await user.click(screen.getByRole('button', { name: /reset/i }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));

    for (const name of [ALL_TOOLS, ...TOOL_BOXES]) expect(box(name)).toBeChecked();
  });

  it('lets a saved list switch to all tools', async () => {
    const { user, box, save } = await openDefaultAgent(['read_file']);
    expect(box(ALL_TOOLS)).not.toBeChecked();
    expect(box(/Server: ping/)).not.toBeChecked();

    await user.click(box(ALL_TOOLS));

    expect(await save()).toEqual(['*']);
  });

  it('keeps a list a list when the last box of it is ticked', async () => {
    const { user, box, save } = await openDefaultAgent(['read_file', 'mcp__srv__ping']);

    await user.click(box(/Server: pong/));

    expect(await save()).toEqual(['read_file', 'mcp__srv__ping', 'mcp__srv__pong']);
  });

  it('ticks the tools of a server wildcard and narrows it when one is unticked', async () => {
    const { user, box, save } = await openDefaultAgent(['mcp__srv__*']);
    expect(box(/Server: ping/)).toBeChecked();
    expect(box(/Server: pong/)).toBeChecked();
    expect(box(/read_file/)).not.toBeChecked();

    await user.click(box(/Server: ping/));

    expect(await save()).toEqual(['mcp__srv__pong']);
  });
});
