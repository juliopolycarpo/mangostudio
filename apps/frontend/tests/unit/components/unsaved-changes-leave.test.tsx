/**
 * Leaving a settings editor with unsaved work asks first: another page, the
 * browser's back button, and a reload or a closed tab.
 */

import { afterEach, describe, expect, it, jest } from 'bun:test';

import { messages as settingsMessages } from '@mangostudio/shared/i18n/en-settings';
import { createBrowserHistory, type RouterHistory } from '@tanstack/react-router';
import userEvent from '@testing-library/user-event';

import { UnsavedChangesGuard } from '../../../src/components/settings/UnsavedChangesGuard';
import { AgentSettingsPage } from '../../../src/features/settings/agents/components/AgentSettingsPage';
import { McpServerForm } from '../../../src/features/settings/mcp/components/McpServerForm';
import { act, screen, waitFor } from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const labels = settingsMessages.settings.agents;

const AGENT = {
  id: 'user:researcher',
  name: 'Researcher',
  description: 'Finds useful context.',
  kind: 'user',
  role: 'subagent',
  source: { type: 'markdown', path: '/home/user/.mango/agents/researcher.md' },
  systemPrompt: 'Research first.',
  toolNames: [],
  toolsEnabled: true,
  subagentIds: [],
  metadata: {},
};

function question() {
  return screen.queryByRole('dialog', { name: labels.confirmResetTitle });
}

/** Asks the router for another page, as a link or the sidebar does. */
async function goElsewhere(router: {
  navigate: (options: { to: string }) => Promise<unknown>;
}): Promise<void> {
  await act(async () => {
    void router.navigate({ to: '/elsewhere' });
    await Promise.resolve();
  });
}

/** A reload or a closed tab: true when the browser would ask first. */
function unloadIsBlocked(): boolean {
  const event = new window.Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

let history: RouterHistory | undefined;
afterEach(() => {
  history?.destroy();
  history = undefined;
});

describe('leaving the agent editor', () => {
  async function renderEditor() {
    scenario
      .respondWithJson('GET', '/api/settings/agents', { body: { agents: [AGENT] } })
      .respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } });
    return renderWithRouter(<AgentSettingsPage />, '/settings/agents');
  }

  it('asks before another page drops an unsaved edit, and stays on Cancel', async () => {
    const user = userEvent.setup();
    const { router } = await renderEditor();
    await user.type(await screen.findByLabelText('System prompt'), ' more');

    await goElsewhere(router);
    await user.click(await screen.findByRole('button', { name: labels.cancel }));

    expect(question()).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/settings/agents');
    expect(screen.getByLabelText('System prompt')).toHaveValue('Research first. more');

    await goElsewhere(router);
    await user.click(await screen.findByRole('button', { name: labels.confirmReset }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'));
  });

  it('lets a clean editor go without asking', async () => {
    const { router } = await renderEditor();
    await screen.findByLabelText('System prompt');

    await goElsewhere(router);

    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'));
    expect(question()).not.toBeInTheDocument();
  });
});

describe('leaving the MCP server form', () => {
  it('asks once something was typed into a new server', async () => {
    scenario.respondWithJson('GET', '/api/environments', { body: [] });
    const user = userEvent.setup();
    const { router } = await renderWithRouter(
      <McpServerForm
        isSaving={false}
        submitError={null}
        onConflictSettled={jest.fn()}
        onSubmit={jest.fn()}
        onClose={jest.fn()}
      />,
      '/settings/mcp'
    );
    await user.type(screen.getByLabelText(settingsMessages.settings.mcp.nameLabel), 'Docs');

    await goElsewhere(router);

    expect(await screen.findByRole('dialog', { name: labels.confirmResetTitle })).toBeVisible();
    expect(router.state.location.pathname).toBe('/settings/mcp');
  });
});

describe('UnsavedChangesGuard with the browser history', () => {
  it('has the browser ask before a reload or a closed tab', async () => {
    history = createBrowserHistory();
    const { unmount } = await renderWithRouter(<UnsavedChangesGuard />, '/', history);

    expect(unloadIsBlocked(), 'unsaved work, expected the unload to be held').toBe(true);
    unmount();
    expect(unloadIsBlocked(), 'nothing mounted, expected the unload to go on').toBe(false);
  });

  it('asks on the back button', async () => {
    window.history.replaceState(null, '', '/first');
    history = createBrowserHistory();
    history.push('/editor');
    history.flush();
    const user = userEvent.setup();
    const { router } = await renderWithRouter(<UnsavedChangesGuard />, '/editor', history);

    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await user.click(await screen.findByRole('button', { name: labels.cancel }));

    expect(router.state.location.pathname, 'page after Cancel on back').toBe('/editor');
  });
});
