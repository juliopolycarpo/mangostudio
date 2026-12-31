import { afterEach, describe, expect, it, jest } from 'bun:test';

import {
  type AgentProfile,
  parseAgentMarkdown,
  serializeAgentMarkdown,
} from '@mangostudio/shared/agents';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { useEffect, useSyncExternalStore } from 'react';

import { chatCapabilitiesQueryOptions } from '../../../src/features/chat/hooks/use-chat-capabilities';
import { AgentSettingsPage } from '../../../src/features/settings/agents/components/AgentSettingsPage';
import { AgentToolPicker } from '../../../src/features/settings/agents/components/AgentToolPicker';
import {
  act,
  fireEvent,
  flushAsyncRender,
  render,
  screen,
  waitFor,
  within,
} from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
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

    await renderWithRouter(<AgentSettingsPage />);

    expect(await screen.findByRole('radio', { name: /chat/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /default/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /researcher/i })).toBeInTheDocument();
  });

  /** Reset and Save answer the same question, so a clean editor disables both. */
  it('disables Reset while there is nothing to undo, and enables it after an edit', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    await renderWithRouter(<AgentSettingsPage />);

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

    await renderWithRouter(<AgentSettingsPage />);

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

    await renderWithRouter(<AgentSettingsPage />);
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

    await renderWithRouter(<AgentSettingsPage />);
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

    await renderWithRouter(<AgentSettingsPage />);

    await screen.findByRole('heading', { name: 'Chat' });

    expect(screen.queryByRole('button', { name: 'Markdown' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Path')).not.toBeInTheDocument();
  });

  it('renders markdown controls for user agents', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    await renderWithRouter(<AgentSettingsPage />);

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

    await renderWithRouter(<AgentSettingsPage />);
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

    await renderWithRouter(<AgentSettingsPage />);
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

    await renderWithRouter(<AgentSettingsPage />);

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

    await renderWithRouter(<AgentSettingsPage />);

    await user.click(await screen.findByRole('button', { name: 'Create agent' }));

    expect(screen.getByRole('heading', { name: 'New agent' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('New agent')).toBeInTheDocument();
  });

  it('starts a draft agent from the empty state action', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: { agents: [] } });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });

    await renderWithRouter(<AgentSettingsPage />);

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
    await renderWithRouter(
      <AgentSettingsWithCapabilityProbe onQueryClient={(client) => (queryClient = client)} />
    );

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

describe('AgentSettingsPage unsaved work', () => {
  const fetchScenario = installFetchScenario();

  /** Holds back one answer of the scenario until the test releases it. */
  function holdResponse(method: string, path: string) {
    const answer = globalThis.fetch;
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (init?.method === method && url.endsWith(path)) await released;
      return answer(input, init);
    }) as typeof fetch;
    return () => release();
  }

  async function openPage() {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: AGENTS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });
    await renderWithRouter(<AgentSettingsPage />);
    await screen.findByRole('radio', { name: /researcher/i });
    return user;
  }

  const prompt = () => screen.getByLabelText<HTMLTextAreaElement>('System prompt');

  it.each([
    { target: 'another agent', open: () => screen.getByRole('radio', { name: /default/i }) },
    { target: 'a new agent', open: () => screen.getByRole('button', { name: 'Create agent' }) },
  ])('asks before leaving unsaved work for $target', async ({ open }) => {
    const user = await openPage();
    await user.type(prompt(), ' edited');

    await user.click(open());
    const dialog = screen.queryByRole('dialog', { name: 'Discard changes?' });
    expect(dialog, 'question before the draft is dropped').toBeInTheDocument();
    expect(dialog).toHaveTextContent('Chat');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(prompt().value, 'draft after Cancel').toBe('Chat prompt. edited');

    await user.click(open());
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(prompt().value, 'prompt of the agent opened by Discard').toBe('');
  });

  it('does not ask when nothing was changed', async () => {
    const user = await openPage();
    await user.click(screen.getByRole('radio', { name: /researcher/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(prompt().value).toBe('Research first.');
  });

  it('keeps the agent being edited open when an earlier save finishes', async () => {
    const user = await openPage();
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/chat', {
      body: { ...AGENTS_RESPONSE.agents[0], systemPrompt: 'Chat prompt. saved' },
    });
    const release = holdResponse('PUT', '/api/settings/agents/chat');

    await user.type(prompt(), ' saved');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('radio', { name: /researcher/i }));
    const discard = screen.queryByRole('button', { name: 'Discard' });
    if (discard) await user.click(discard);
    await user.type(prompt(), ' Then write.');
    release();
    await screen.findByText('Agent saved');

    expect(prompt().value, 'prompt being typed while the save finished').toBe(
      'Research first. Then write.'
    );
  });

  /** What the hub answers for `edits`: the profile as its file reads back. */
  function storedResearcher(edits: Partial<AgentProfile>): AgentProfile {
    const profile = { ...AGENTS_RESPONSE.agents[2], ...edits } as AgentProfile;
    return parseAgentMarkdown(serializeAgentMarkdown(profile), {
      id: 'user:researcher',
      path: AGENTS_RESPONSE.agents[2]?.source.path,
    });
  }

  function serveSavedResearcher(stored: AgentProfile) {
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/user%3Aresearcher', {
      body: stored,
    });
    fetchScenario.respondWithJson('GET', '/api/settings/agents', {
      body: { agents: [...AGENTS_RESPONSE.agents.slice(0, 2), stored] },
    });
  }

  it('counts a saved agent as saved when the hub trimmed its text, and leaves the text alone', async () => {
    const user = await openPage();
    await user.click(screen.getByRole('radio', { name: /researcher/i }));
    await user.type(prompt(), ' Then write.{Enter}');
    serveSavedResearcher(storedResearcher({ systemPrompt: prompt().value }));

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Agent saved');
    await flushAsyncRender();

    expect(prompt().value).toBe('Research first. Then write.\n');
    await user.click(screen.getByRole('radio', { name: /default/i }));
    expect(
      screen.queryByRole('dialog', { name: 'Discard changes?' }),
      '(leaving a saved agent): expected no question about unsaved work'
    ).not.toBeInTheDocument();
  });

  it('keeps what was typed during the save, and still counts it as unsaved', async () => {
    const user = await openPage();
    await user.click(screen.getByRole('radio', { name: /researcher/i }));
    await user.type(prompt(), '{Enter}');
    serveSavedResearcher(storedResearcher({ systemPrompt: prompt().value }));
    const release = holdResponse('PUT', '/api/settings/agents/user%3Aresearcher');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.type(prompt(), 'Then write.');
    release();
    await screen.findByText('Agent saved');
    await flushAsyncRender();

    expect(prompt().value).toBe('Research first.\nThen write.');
    await user.click(screen.getByRole('radio', { name: /default/i }));
    expect(screen.getByRole('dialog', { name: 'Discard changes?' })).toBeInTheDocument();
  });

  describe('in raw Markdown', () => {
    const parsed = { ...AGENTS_RESPONSE.agents[2], systemPrompt: 'Typed as Markdown.' };

    async function typeRawMarkdown() {
      const user = await openPage();
      await user.click(screen.getByRole('radio', { name: /researcher/i }));
      await user.click(screen.getByRole('button', { name: 'Markdown' }));
      const raw = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Raw Markdown' });
      fireEvent.change(raw, {
        target: { value: raw.value.replace('Research first.', 'Typed as Markdown.') },
      });
      return user;
    }

    it('counts typed text as unsaved, and saves what it says', async () => {
      const user = await typeRawMarkdown();
      fetchScenario.respondWithJson('POST', '/api/settings/agents/preview', {
        body: { profile: parsed },
      });
      fetchScenario.respondWithJson('PUT', '/api/settings/agents/user%3Aresearcher', {
        body: parsed,
      });

      const save = screen.getByRole('button', { name: 'Save' });
      expect(save).toBeEnabled();
      await user.click(save);
      await screen.findByText('Agent saved');

      const put = fetchScenario.fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(JSON.parse(put?.[1]?.body as string)).toMatchObject({
        systemPrompt: 'Typed as Markdown.',
      });
    });

    it('carries typed text over to the fields', async () => {
      const user = await typeRawMarkdown();
      fetchScenario.respondWithJson('POST', '/api/settings/agents/preview', {
        body: { profile: parsed },
      });

      await user.click(screen.getByRole('button', { name: 'Fields' }));

      await waitFor(() => {
        expect(prompt().value, 'prompt field after leaving the raw view').toBe(
          'Typed as Markdown.'
        );
      });
    });

    it('stays in the raw view, unsaved, when the text cannot be read', async () => {
      const user = await typeRawMarkdown();
      fetchScenario.respondWithJson('POST', '/api/settings/agents/preview', {
        status: 422,
        body: { error: 'Agent role must be primary, subagent, or both.', code: 'VALIDATION' },
      });

      await user.click(screen.getByRole('button', { name: 'Fields' }));
      await screen.findByText(/must be primary, subagent, or both/);

      const raw = screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'Raw Markdown' });
      expect(raw?.value, 'text the user typed').toContain('Typed as Markdown.');
    });
  });
});

describe('AgentSettingsPage with the same agent open in another tab', () => {
  const fetchScenario = installFetchScenario();

  function listWithResearcher(overrides: Record<string, unknown>) {
    const agents = AGENTS_RESPONSE.agents.map((agent) =>
      agent.id === 'user:researcher' ? { ...agent, ...overrides } : agent
    );
    fetchScenario.respondWithJson('GET', '/api/settings/agents', { body: { agents } });
    return agents.find((agent) => agent.id === 'user:researcher');
  }

  async function openResearcher() {
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: TOOLS_RESPONSE });
    listWithResearcher({ revision: '"1"', frontmatter: 'name: Researcher\nhooks: {a: 1}' });
    const user = userEvent.setup();
    let queryClient: QueryClient | undefined;
    await renderWithRouter(
      <AgentSettingsWithCapabilityProbe
        onQueryClient={(client) => {
          queryClient = client;
        }}
      />
    );
    await user.click(await screen.findByRole('radio', { name: /researcher/i }));
    const refetch = () =>
      act(async () => {
        await queryClient?.invalidateQueries({ queryKey: ['agent-settings'] });
      });
    return { user, refetch };
  }

  const theirs = {
    revision: '"2"',
    systemPrompt: 'Theirs.',
    frontmatter: 'name: Researcher\nhooks: {a: 2}',
  };
  const prompt = () => screen.getByLabelText('System prompt');
  const description = () => screen.getByLabelText('Description');
  const conflict = () => screen.queryByText('This was changed somewhere else');

  it('shows the newer version in an editor with nothing unsaved', async () => {
    const { refetch } = await openResearcher();
    listWithResearcher(theirs);
    await refetch();

    await waitFor(() => expect(prompt()).toHaveValue('Theirs.'));
    expect(conflict()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('keeps the draft when the hub refuses it, then saves it over the newer version', async () => {
    const { user } = await openResearcher();
    await user.type(description(), ' Mine.');
    listWithResearcher(theirs);
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/user%3Aresearcher', {
      status: 409,
      body: { error: 'The agent changed.', code: 'CONFLICT' },
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(conflict()).toBeInTheDocument());
    expect(description()).toHaveValue('Finds useful context. Mine.');
    expect(prompt()).toHaveValue('Research first.');

    await user.click(screen.getByRole('button', { name: 'Keep my edits' }));
    expect(conflict()).not.toBeInTheDocument();
    expect(prompt()).toHaveValue('Theirs.');
    const merged = listWithResearcher({
      ...theirs,
      description: 'Finds useful context. Mine.',
      revision: '"3"',
    });
    fetchScenario.respondWithJson('PUT', '/api/settings/agents/user%3Aresearcher', {
      body: merged,
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Agent saved');

    const puts = fetchScenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts.map(([, init]) => new Headers(init?.headers).get('if-match'))).toEqual([
      '"1"',
      '"2"',
    ]);
    expect(JSON.parse(puts[1]?.[1]?.body as string)).toMatchObject({
      description: 'Finds useful context. Mine.',
      systemPrompt: 'Theirs.',
      // The text MangoStudio does not understand comes from the version it is saved over.
      frontmatter: theirs.frontmatter,
    });
  });

  it('offers the saved version as soon as another tab saves over an open draft', async () => {
    const { user, refetch } = await openResearcher();
    await user.type(description(), ' Mine.');
    listWithResearcher(theirs);
    await refetch();

    await waitFor(() => expect(conflict()).toBeInTheDocument());
    expect(description()).toHaveValue('Finds useful context. Mine.');
    await user.click(screen.getByRole('button', { name: 'Load the saved version' }));

    expect(description()).toHaveValue('Finds useful context.');
    expect(prompt()).toHaveValue('Theirs.');
    expect(conflict()).not.toBeInTheDocument();
  });
});

describe('AgentToolPicker', () => {
  afterEach(() => localStorage.removeItem('mangostudio:locale'));

  it('names the tools in the language of the page', () => {
    localStorage.setItem('mangostudio:locale', 'pt-BR');

    render(
      <AgentToolPicker
        label="Allowed tools"
        allToolsLabel="All tools"
        disabledLabel="No tools available."
        storedAllTools={false}
        tools={TOOLS_RESPONSE.tools}
        selectedToolNames={[]}
        onChange={jest.fn()}
      />
    );

    expect(screen.getByRole('checkbox', { name: /Listar diretório/ })).toBeInTheDocument();
  });

  it('calls update callback with selected tool names', async () => {
    const user = userEvent.setup();
    const onChange = jest.fn();

    render(
      <AgentToolPicker
        label="Allowed tools"
        allToolsLabel="All tools"
        disabledLabel="No tools available."
        storedAllTools={false}
        tools={TOOLS_RESPONSE.tools}
        selectedToolNames={['read_file']}
        onChange={onChange}
      />
    );

    await user.click(screen.getByRole('checkbox', { name: /list directory/i }));

    expect(onChange).toHaveBeenCalledWith(['read_file', 'list_directory']);
  });

  // happy-dom lays nothing out, so this pins the class: a fieldset is otherwise as wide
  // as its longest tool name and runs off a narrow screen.
  it('lets a long tool name be cut instead of widening the page', () => {
    render(
      <AgentToolPicker
        label="Allowed tools"
        allToolsLabel="All tools"
        disabledLabel="No tools available."
        storedAllTools={false}
        tools={TOOLS_RESPONSE.tools}
        selectedToolNames={[]}
        onChange={jest.fn()}
      />
    );

    expect(screen.getByRole('group', { name: 'Allowed tools' })).toHaveClass('min-w-0');
  });
});
