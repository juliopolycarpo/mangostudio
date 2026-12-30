/**
 * The composer's thinking and effort chips against the hub: what they show is
 * what the turn uses, and a click changes what they show. They read and write
 * the provider's setting, unless the selected saved agent fixes the value.
 *
 * Drives the real chat route over the real app state; only `fetch` is faked.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import type { ProviderSettingsDescriptor } from '@mangostudio/shared/provider-settings';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AppContext } from '../../../src/lib/app-context';
import { flushAsyncRender, render } from '../../support/harness/render';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { routerWithLinkStub } from '../../support/mocks/router';

void mock.module(
  '@tanstack/react-router',
  await routerWithLinkStub({
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    useParams: () => ({}),
  })
);

const { useAppState } = await import('../../../src/hooks/use-app-state');
const { Route } = await import('../../../src/routes/_authenticated/index');

const MODEL = {
  modelId: 'deepseek-chat',
  resourceName: 'deepseek-chat',
  displayName: 'DeepSeek Chat',
  supportedActions: ['chat'],
  provider: 'deepseek' as const,
  capabilities: { text: true, image: false, streaming: true, reasoning: true },
};

function descriptor(
  settings: Partial<ProviderSettingsDescriptor['settings']> = {}
): ProviderSettingsDescriptor {
  return {
    provider: 'deepseek',
    displayName: 'DeepSeek',
    scope: 'provider',
    reasoning: {
      supportedEfforts: ['high', 'max'],
      defaultEffort: 'high',
      maxEffort: 'max',
      thinkingToggleSupported: true,
      reasoningWithToolsSupported: true,
    },
    promptCachingSupported: false,
    promptCachePreferences: [],
    toolUseSupported: true,
    reasoningEffortSupported: true,
    parallelToolCallsSupported: true,
    providerCompactionSupported: true,
    structuredOutputSupported: false,
    maxOutputTokensLimit: 64_000,
    settings: {
      provider: 'deepseek',
      thinkingEnabled: true,
      reasoningEffort: 'max',
      maxToolIterations: 15,
      providerCompactionEnabled: true,
      ...settings,
    },
    deprecated: false,
  };
}

function required<T>(name: string, value: T | undefined): T {
  if (value === undefined) throw new Error(`(${name}): expected a value | received undefined`);
  return value;
}

const PROVIDER_PATH = '/api/settings/providers/deepseek';
const scenario = createFetchScenario();
const answerFromRegistry = required('fetch scenario', scenario.fetchMock.getMockImplementation());
const ChatRoute = required('chat route component', Route.options.component);
let saved: ProviderSettingsDescriptor;
let refuseSaves: boolean;
let providerRequests: number;

function hubWith(options: { chatModel?: string | null; agent?: object } = {}) {
  const { chatModel = MODEL.modelId, agent = {} } = options;
  const respond = (path: string, body: unknown) => scenario.respondWithJson('GET', path, { body });
  respond('/api/chats?limit=50', {
    items: [
      {
        id: 'chat-1',
        title: 'First chat',
        createdAt: 1,
        updatedAt: 1,
        textModel: chatModel,
        environmentId: 'local',
        runner: { kind: 'mangostudio', agentId: 'default' },
      },
    ],
    nextCursor: null,
  });
  respond('/api/chats/chat-1/messages?limit=50&order=desc', { messages: [], nextCursor: null });
  respond('/api/settings/models', {
    configured: true,
    status: 'ready',
    allModels: [MODEL],
    textModels: [MODEL],
    imageModels: [],
    discoveredTextModels: [MODEL],
    discoveredImageModels: [],
  });
  respond('/api/settings/agents', { agents: [{ ...BUILT_IN_DEFAULT_AGENT, ...agent }] });
  // An older release stored app-level copies; they must not reach the composer.
  respond('/api/settings/app', {
    ...DEFAULT_APP_SETTINGS,
    thinkingEnabled: false,
    reasoningEffort: 'low',
    revision: '"r1"',
    libraryLocationDefaultsPending: false,
  });
  scenario.fetchMock.mockImplementation(async (input, init) => {
    const request = new Request(
      input instanceof Request ? input : new URL(input, 'http://localhost'),
      init
    );
    if (new URL(request.url).pathname !== PROVIDER_PATH) return answerFromRegistry(input, init);
    providerRequests += 1;
    if (request.method === 'PUT') {
      if (refuseSaves)
        return Response.json({ error: 'refused', code: 'INTERNAL' }, { status: 500 });
      saved = descriptor({ ...saved.settings, ...((await request.json()) as object) });
    }
    return Response.json(saved);
  });
  scenario.install();
}

function ChatRouteHarness() {
  const app = useAppState();
  return (
    <AppContext value={app}>
      <ChatRoute />
    </AppContext>
  );
}

const thinkingChip = () => screen.findByRole('button', { name: 'Reasoning' });

beforeEach(() => {
  saved = descriptor();
  refuseSaves = false;
  providerRequests = 0;
});

afterEach(() => {
  scenario.restore();
});

describe('composer thinking controls', () => {
  it("shows the provider's setting, not the app-level copy", async () => {
    hubWith();
    render(<ChatRouteHarness />);

    await waitFor(async () => expect(await thinkingChip()).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveTextContent('effort:Maximum');
  });

  it('saves a click to the provider and shows it', async () => {
    const user = userEvent.setup();
    hubWith();
    render(<ChatRouteHarness />);

    await user.click(await thinkingChip());

    await waitFor(() => expect(saved.settings.thinkingEnabled).toBe(false));
    expect(await thinkingChip()).toHaveAttribute('aria-pressed', 'false');
  });

  it('takes a refused change back and says so', async () => {
    const user = userEvent.setup();
    hubWith();
    refuseSaves = true;
    render(<ChatRouteHarness />);

    await user.click(await thinkingChip());

    expect(await screen.findByText('refused')).toBeInTheDocument();
    await waitFor(async () => expect(await thinkingChip()).toHaveAttribute('aria-pressed', 'true'));
  });

  it('follows the provider of the model a chat with no stored model runs on', async () => {
    hubWith({ chatModel: null });
    render(<ChatRouteHarness />);

    expect(await thinkingChip()).toHaveAttribute('aria-pressed', 'true');
  });

  it('states a value the selected agent sets, and still offers the other one', async () => {
    const user = userEvent.setup();
    hubWith({ agent: { thinkingEnabled: true } });
    render(<ChatRouteHarness />);

    const effort = await screen.findByRole('combobox', { name: 'Effort' });
    expect(screen.queryByRole('button', { name: 'Reasoning' })).toBeNull();
    expect(screen.getByText(/set by the selected agent/i)).toBeInTheDocument();

    await user.click(effort);
    await user.click(screen.getByRole('option', { name: 'High' }));

    await waitFor(() => expect(saved.settings.reasoningEffort).toBe('high'));
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveTextContent('effort:High');
  });

  it('names the effort the hub runs when the agent asks for one the provider lacks', async () => {
    hubWith({ agent: { thinkingEnabled: true, reasoningEffort: 'low' } });
    render(<ChatRouteHarness />);

    await waitFor(() => expect(screen.getAllByText(/set by the selected agent/i)).toHaveLength(2));
    expect(screen.getByText('High')).toBeInTheDocument();
  });

  it('offers nothing when the provider has no thinking to turn on', async () => {
    saved = {
      ...descriptor(),
      reasoning: { ...descriptor().reasoning, thinkingToggleSupported: false },
    };
    hubWith();
    render(<ChatRouteHarness />);

    await waitFor(() => expect(providerRequests).toBe(1));
    await flushAsyncRender();

    expect(screen.queryByRole('button', { name: 'Reasoning' })).toBeNull();
  });
});
