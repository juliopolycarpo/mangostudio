/**
 * A model picked in the composer while no chat exists: the page shows it, the chat that the first
 * message creates stores it, and the message runs on it.
 *
 * Drives the real chat route over the real app state; only `fetch` is faked.
 */

import { afterEach, describe, expect, it, mock } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AppContext } from '../../../src/lib/app-context';
import { render } from '../../support/harness/render';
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

const model = (modelId: string, displayName: string) => ({
  modelId,
  resourceName: modelId,
  displayName,
  supportedActions: ['chat'],
  provider: 'deepseek' as const,
  capabilities: { text: true, image: false, streaming: true, reasoning: false },
});
const MODELS = [model('first-model', 'First model'), model('second-model', 'Second model')];

const scenario = createFetchScenario();
const ChatRoute = Route.options.component;
if (!ChatRoute) throw new Error('(chat route component): expected a value | received undefined');

function hubWithoutChats() {
  const respond = (path: string, body: unknown) => scenario.respondWithJson('GET', path, { body });
  respond('/api/chats?limit=50', { items: [], nextCursor: null });
  respond('/api/settings/models', {
    configured: true,
    status: 'ready',
    allModels: MODELS,
    textModels: MODELS,
    imageModels: [],
    discoveredTextModels: MODELS,
    discoveredImageModels: [],
  });
  respond('/api/settings/agents', { agents: [BUILT_IN_DEFAULT_AGENT] });
  respond('/api/settings/app', {
    ...DEFAULT_APP_SETTINGS,
    revision: '"r1"',
    libraryLocationDefaultsPending: false,
  });
  scenario.respondWithJson('POST', '/api/chats', {
    body: {
      id: 'chat-new',
      title: 'New chat',
      createdAt: 1,
      updatedAt: 1,
      textModel: null,
      environmentId: 'local',
      runner: { kind: 'mangostudio', agentId: 'default' },
    },
    status: 201,
  });
  // How the turn goes is not the subject: the hub refuses it.
  scenario.respondWithJson('POST', '/api/respond/stream', {
    status: 503,
    body: { error: 'refused', code: 'PROVIDER_ERROR' },
  });
  scenario.respondWithJson('PUT', '/api/chats/chat-new', { body: { success: true } });
  scenario.install();
}

async function requestsTo(method: string, path: string): Promise<unknown[]> {
  const bodies: unknown[] = [];
  for (const [input, init] of scenario.fetchMock.mock.calls) {
    const request = new Request(
      input instanceof Request ? input.clone() : new URL(input, 'http://localhost'),
      init
    );
    if (request.method === method && new URL(request.url).pathname === path) {
      bodies.push(await request.json());
    }
  }
  return bodies;
}

function ChatRouteHarness() {
  const app = useAppState();
  return <AppContext value={app}>{ChatRoute ? <ChatRoute /> : null}</AppContext>;
}

afterEach(() => {
  scenario.restore();
});

describe('a model picked before the first message', () => {
  it('is shown, stored in the new chat and used for the message', async () => {
    const user = userEvent.setup();
    hubWithoutChats();
    render(<ChatRouteHarness />);

    const selector = await screen.findByRole('button', { name: 'model' });
    await waitFor(() => expect(selector).toHaveTextContent('First model'));
    await user.click(selector);
    await user.click(await screen.findByRole('button', { name: /^Second model/ }));
    expect(selector).toHaveTextContent('Second model');

    await user.type(screen.getByRole('textbox'), 'Hello{Enter}');
    await waitFor(async () =>
      expect(await requestsTo('POST', '/api/respond/stream')).toMatchObject([
        { chatId: 'chat-new', model: 'second-model' },
      ])
    );
    expect(await requestsTo('PUT', '/api/chats/chat-new')).toContainEqual({
      textModel: 'second-model',
    });
  });
});
