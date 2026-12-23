import { describe, expect, it, jest } from 'bun:test';

import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { useEffect, useSyncExternalStore } from 'react';

import { chatCapabilitiesQueryOptions } from '../../../src/features/chat/hooks/use-chat-capabilities';
import { AgentSettingsPage } from '../../../src/features/settings/agents/components/AgentSettingsPage';
import { AgentToolPicker } from '../../../src/features/settings/agents/components/AgentToolPicker';
import { act, fireEvent, render, screen, waitFor, within } from '../../support/harness/render';
import { chooseOption } from '../../support/harness/select';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const AGENTS_RESPONSE = {
  agents: [
    {
      id: 'chat',
      name: 'Chat',
      description: 'General-purpose chat.',
      kind: 'builtin',
      role: 'primary',
      source: { type: 'builtin' },
      systemPrompt: 'Chat prompt.',
      toolNames: ['read_file'],
      toolsEnabled: true,
      subagentIds: [],
      metadata: {},
    },
    {
      id: 'default',
      name: 'Default',
      description: 'Default task agent.',
      kind: 'builtin',
      role: 'both',
      source: { type: 'builtin' },
      systemPrompt: '',
      toolNames: [],
      toolsEnabled: true,
      subagentIds: [],
      metadata: {},
    },
    {
      id: 'user:researcher',
      name: 'Researcher',
      description: 'Finds useful context.',
      kind: 'user',
      role: 'subagent',
      source: { type: 'markdown', path: '/home/user/.mango/agents/researcher.md' },
      systemPrompt: 'Research first.',
      toolNames: ['read_file'],
      toolsEnabled: true,
      subagentIds: [],
      metadata: {},
    },
  ],
};

const TOOLS_RESPONSE = {
  tools: [
    {
      name: 'read_file',
      title: 'Read File',
      description: 'Read files.',
      category: 'system',
      enabled: true,
      canDisable: true,
      parameters: {},
      parameterDescriptors: [],
    },
    {
      name: 'list_directory',
      title: 'List Directory',
      description: 'List directories.',
      category: 'system',
      enabled: true,
      canDisable: true,
      parameters: {},
      parameterDescriptors: [],
    },
  ],
} as const;

const CAPABILITIES_KEY: readonly unknown[] = chatCapabilitiesQueryOptions({
  chatId: 'chat-1',
}).queryKey;

function AgentSettingsWithCapabilityProbe({
  onQueryClient,
}: {
  onQueryClient?: (queryClient: QueryClient) => void;
}) {
  const queryClient = useQueryClient();
  const isInvalidated = useSyncExternalStore(
    (notify) => queryClient.getQueryCache().subscribe(notify),
    () => queryClient.getQueryState(CAPABILITIES_KEY)?.isInvalidated ?? false
  );

  useEffect(() => {
    onQueryClient?.(queryClient);
    queryClient.setQueryData(CAPABILITIES_KEY, 'cached');
  }, [onQueryClient, queryClient]);

  return (
    <>
      <output aria-label="Capability cache state">{isInvalidated ? 'stale' : 'fresh'}</output>
      <AgentSettingsPage />
    </>
  );
}

describe('AgentSettingsPage', () => {
  const fetchScenario = installFetchScenario();

  it('renders Chat, Default, and user agents', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    expect(await screen.findByRole('radio', { name: /chat/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /default/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /researcher/i })).toBeInTheDocument();
  });

  /** Reset and Save answer the same question, so a clean editor disables both. */
  it('disables Reset while there is nothing to undo, and enables it after an edit', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    const prompt = await screen.findByLabelText('System prompt');
    expect(screen.getByRole('button', { name: /reset/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    await user.type(prompt, ' more');

    expect(screen.getByRole('button', { name: /reset/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  /** An empty prompt is a real value, so the field says what the model then gets. */
  it('explains an empty system prompt, and drops the note once there is text', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    const hint =
      /No instructions: the model gets only your rule files, the working folder, skills and to-dos/;
    await screen.findByLabelText('System prompt');
    expect(screen.queryByText(hint)).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /researcher/i }));
    const prompt = screen.getByLabelText('System prompt');
    await user.clear(prompt);
    expect(prompt).toHaveValue('');
    expect(screen.getByText(hint)).toBeInTheDocument();

    await user.type(prompt, 'Be brief.');
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
  });

  it('says that an empty Default agent prompt uses the text system prompt setting', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);
    await user.click(await screen.findByRole('radio', { name: /default/i }));

    const hint = /uses the "Default text system prompt" from the Prompts settings/;
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.queryByText(/No instructions/)).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('System prompt'), 'Be brief.');
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
  });

  it('shows unset thinking as the provider setting, and saves only a chosen value', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/default', {
      body: AGENTS_RESPONSE.agents.find((agent) => agent.id === 'default'),
    });
    const savedBodies = () =>
      fetchScenario.fetchMock.mock.calls
        .filter(([, init]) => init?.method === 'PUT')
        .map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>);

    render(<AgentSettingsPage />);
    await user.click(await screen.findByRole('radio', { name: /default/i }));
    expect(screen.getByRole('combobox', { name: 'Thinking' })).toHaveTextContent(
      'Use the provider setting'
    );

    await user.type(screen.getByLabelText('System prompt'), 'Be brief.');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(savedBodies()).toHaveLength(1));
    expect(savedBodies()[0]).not.toHaveProperty('thinkingEnabled');

    await chooseOption('Thinking', 'Off');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(savedBodies()).toHaveLength(2));
    expect(savedBodies()[1]).toMatchObject({ thinkingEnabled: false });
  });

  it('does not render markdown controls for built-in agents', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    await screen.findByRole('heading', { name: 'Chat' });

    expect(screen.queryByRole('button', { name: 'Markdown' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Path')).not.toBeInTheDocument();
  });

  it('renders markdown controls for user agents', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    await user.click(await screen.findByRole('radio', { name: /researcher/i }));

    expect(screen.getByRole('button', { name: 'Markdown' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('/home/user/.mango/agents/researcher.md')).toBeInTheDocument();
  });

  it('shows the reasoning fields and metadata in the raw markdown of a user agent', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', {
      body: {
        agents: AGENTS_RESPONSE.agents.map((agent) =>
          agent.id === 'user:researcher'
            ? {
                ...agent,
                thinkingEnabled: true,
                reasoningEffort: 'high',
                maxToolIterations: 12,
                metadata: { color: 'mango' },
              }
            : agent
        ),
      },
    });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);
    await user.click(await screen.findByRole('radio', { name: /researcher/i }));
    await user.click(screen.getByRole('button', { name: 'Markdown' }));

    // Preview parses this text back into the draft, so a line missing here is a
    // setting the preview would clear.
    // Matched on the element's value: display-value queries collapse newlines.
    const raw = screen.getByDisplayValue<HTMLTextAreaElement>(/name: "Researcher"/);
    expect(raw.value.split('\n')).toEqual(
      expect.arrayContaining([
        'thinkingEnabled: true',
        'reasoningEffort: high',
        'maxToolIterations: 12',
        'color: "mango"',
      ])
    );
  });

  it('keeps the raw text and reports a preview the server refused', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });
    fetchScenario.respondWithJson('POST', '/api/settings/agents/preview', {
      status: 422,
      body: { error: 'Agent role must be primary, subagent, or both.', code: 'VALIDATION' },
    });

    render(<AgentSettingsPage />);
    await user.click(await screen.findByRole('radio', { name: /researcher/i }));
    await user.click(screen.getByRole('button', { name: 'Markdown' }));
    const markdown = screen.getByRole('textbox', { name: 'Raw Markdown' });
    fireEvent.change(markdown, { target: { value: '---\nrole: nobody\n---\n' } });
    // A rejection nobody handles fails this test: the runner reports it itself.
    await user.click(screen.getByRole('button', { name: 'Preview' }));

    expect(await screen.findByText(/must be primary, subagent, or both/)).toBeInTheDocument();
    expect(markdown).toHaveValue('---\nrole: nobody\n---\n');
  });

  it('exposes Primary, Subagent, and Both role options', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    // The roles are in the panel the trigger opens, not in the trigger, which
    // shows only the current one.
    fireEvent.click(await screen.findByRole('combobox', { name: 'Role' }));

    const roles = within(await screen.findByRole('listbox', { name: 'Role' }));
    expect(roles.getByRole('option', { name: 'Primary' })).toBeInTheDocument();
    expect(roles.getByRole('option', { name: 'Subagent' })).toBeInTheDocument();
    expect(roles.getByRole('option', { name: 'Both' })).toBeInTheDocument();
  });

  it('starts a draft agent from the populated header action', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    await user.click(await screen.findByRole('button', { name: 'Create agent' }));

    expect(screen.getByRole('heading', { name: 'New agent' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('New agent')).toBeInTheDocument();
  });

  it('starts a draft agent from the empty state action', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: { agents: [] } });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    render(<AgentSettingsPage />);

    await screen.findByText('No agents yet');
    // One way in: the header does not repeat the empty state's action.
    await user.click(screen.getByRole('button', { name: 'Create agent' }));

    expect(screen.getByRole('heading', { name: 'New agent' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('New agent')).toBeInTheDocument();
  });

  it('invalidates cached capability projections after saving an agent', async () => {
    const user = userEvent.setup();
    const updatedAgentsResponse = {
      agents: AGENTS_RESPONSE.agents.map((agent) =>
        agent.id === 'chat' ? { ...agent, description: 'Updated chat agent.' } : agent
      ),
    };
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/models', {
      body: {
        configured: false,
        status: 'not-configured',
        allModels: [],
        textModels: [],
        imageModels: [],
        discoveredTextModels: [],
        discoveredImageModels: [],
      },
    });
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/chat', {
      body: updatedAgentsResponse.agents[0],
    });

    let queryClient: QueryClient | undefined;
    render(<AgentSettingsWithCapabilityProbe onQueryClient={(client) => (queryClient = client)} />);

    expect(await screen.findByRole('heading', { name: 'Chat' })).toBeInTheDocument();
    act(() => {
      queryClient?.setQueryData(CAPABILITIES_KEY, 'cached');
    });
    expect(screen.getByLabelText('Capability cache state')).toHaveTextContent('fresh');
    const description = screen.getByLabelText('Description');
    await user.clear(description);
    await user.type(description, 'Updated chat agent.');
    fetchScenario.respondWithJson('GET', '/api/settings/agents', {
      body: updatedAgentsResponse,
    });

    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Agent saved')).toBeInTheDocument();
    expect(screen.getByLabelText('Capability cache state')).toHaveTextContent('stale');
  });
});

describe('AgentToolPicker', () => {
  it('calls update callback with selected tool names', async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();

    render(
      <AgentToolPicker
        label="Allowed tools"
        disabledLabel="No tools available."
        tools={TOOLS_RESPONSE.tools}
        selectedToolNames={['read_file']}
        onChange={onChange}
      />
    );

    await user.click(screen.getByRole('checkbox', { name: /list directory/i }));

    expect(onChange).toHaveBeenCalledWith(['read_file', 'list_directory']);
  });
});
