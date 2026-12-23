/**
 * The `/settings/prompts` route: whether the page says that the Default agent's
 * own prompt keeps the "Default text system prompt" setting out of its chats.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { useQuery } from '@tanstack/react-query';
import type { ComponentType } from 'react';

import { agentSettingsListQueryOptions } from '../../../src/features/settings/agents/queries';
import { DEFAULT_PROMPT_SETTINGS } from '../../../src/hooks/use-global-settings';
import { AppContext } from '../../../src/lib/app-context';
import { Route } from '../../../src/routes/_authenticated/settings/prompts.lazy';
import { screen } from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

const PromptSettingsPage = Route.options.component as ComponentType;
const NOTICE = 'The Default agent has a system prompt of its own';

const fetchScenario = createFetchScenario();

/** Only the settings the page reads; a fuller app would assert a shape it does not use. */
const app = {
  settings: {
    promptSettings: DEFAULT_PROMPT_SETTINGS,
    setTextSystemPrompt: jest.fn(),
    setImageSystemPrompt: jest.fn(),
    updateRuleFileSetting: jest.fn(),
    addCustomRule: jest.fn(),
    removeCustomRule: jest.fn(),
  },
} as never;

function AgentsQueryProbe() {
  return <output>{`agents: ${useQuery(agentSettingsListQueryOptions()).status}`}</output>;
}

async function renderPage(defaultAgentPrompt: string): Promise<void> {
  fetchScenario.respondWithJson('GET', '/api/settings/agents', {
    body: { agents: [{ ...BUILT_IN_DEFAULT_AGENT, systemPrompt: defaultAgentPrompt }] },
  });
  await renderWithRouter(
    <AppContext value={app}>
      <PromptSettingsPage />
      <AgentsQueryProbe />
    </AppContext>
  );
}

describe('prompt settings route', () => {
  beforeEach(() => {
    fetchScenario.install();
  });

  afterEach(() => {
    fetchScenario.restore();
  });

  it('says why the text prompt is not used, and links to the agent', async () => {
    await renderPage('Own prompt');

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open agents' })).toHaveAttribute(
      'href',
      '/settings/agents'
    );
  });

  it('shows no notice while the Default agent has no prompt of its own', async () => {
    await renderPage('  ');

    // Without this the assertion below would pass while the agents still load.
    expect(await screen.findByText('agents: success')).toBeInTheDocument();
    expect(screen.getByLabelText('Default text system prompt')).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});
