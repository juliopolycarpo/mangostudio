/**
 * An agent created or a model switched off in another tab reaches a chat that is
 * already open, over the settings topic and without a reload.
 *
 * Drives the real chat route over the real app state; only `fetch` and the
 * realtime client are faked.
 */

import { afterEach, describe, expect, it, mock } from 'bun:test';

import { BUILT_IN_DEFAULT_AGENT } from '@mangostudio/shared/agents';
import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AppContext } from '../../../src/lib/app-context';
import type { RealtimeTopicListener } from '../../../src/lib/realtime/realtime-client';
import { act, render } from '../../support/harness/render';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { routerWithLinkStub } from '../../support/mocks/router';
import { setTestSession } from '../../support/setup/auth-client-stub';

void mock.module(
  '@tanstack/react-router',
  await routerWithLinkStub({
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    useParams: () => ({}),
  })
);

/** Stands in for the socket: keeps each topic's listeners so a test can speak for the hub. */
const hubTopics = new Map<string, Set<RealtimeTopicListener>>();
void mock.module('@/lib/realtime/realtime-client', () => ({
  bindRealtimeClientToUser: () => {},
  getRealtimeClient: () => ({
    subscribe: (topic: string, listener: RealtimeTopicListener) => {
      const listeners = hubTopics.get(topic) ?? new Set();
      hubTopics.set(topic, listeners.add(listener));
      return () => listeners.delete(listener);
    },
  }),
}));

// Static imports are evaluated before any statement above runs, so these come in afterwards.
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
const KEPT = model('kept-model', 'Kept model');
const SWITCHED_OFF = model('switched-off-model', 'Switched off model');
const NEW_AGENT = { ...BUILT_IN_DEFAULT_AGENT, id: 'user:writer' as const, name: 'Writer' };

const scenario = createFetchScenario();
const ChatRoute = Route.options.component;
if (!ChatRoute) throw new Error('(chat route component): expected a value | received undefined');

/** What the hub answers for the two lists another tab can change. */
function hubHolds(agents: unknown[], textModels: unknown[]) {
  scenario.respondWithJson('GET', '/api/settings/agents', { body: { agents } });
  scenario.respondWithJson('GET', '/api/settings/models', {
    body: {
      configured: true,
      status: 'ready',
      allModels: textModels,
      textModels,
      imageModels: [],
      discoveredTextModels: textModels,
      discoveredImageModels: [],
    },
  });
}

/** Delivers one settings write of another tab to whoever subscribed. */
async function anotherTabWrites(scope: 'agent' | 'models') {
  await act(async () => {
    for (const listener of hubTopics.get('settings') ?? []) {
      await listener({
        type: 'invalidate',
        message: { type: 'invalidate', topic: 'settings', scopes: [scope] },
      });
    }
  });
}

function ChatRouteHarness() {
  const app = useAppState();
  return <AppContext value={app}>{ChatRoute ? <ChatRoute /> : null}</AppContext>;
}

afterEach(() => {
  scenario.restore();
  hubTopics.clear();
});

describe('an open chat tab', () => {
  it('offers an agent created, and drops a model switched off, in another tab', async () => {
    const user = userEvent.setup();
    setTestSession({ user: { id: 'user-test' } });
    scenario.respondWithJson('GET', '/api/chats?limit=50', {
      body: { items: [], nextCursor: null },
    });
    scenario.respondWithJson('GET', '/api/settings/app', {
      body: { ...DEFAULT_APP_SETTINGS, revision: '"r1"', libraryLocationDefaultsPending: false },
    });
    hubHolds([BUILT_IN_DEFAULT_AGENT], [KEPT, SWITCHED_OFF]);
    scenario.install();
    render(<ChatRouteHarness />);

    const agentPicker = await screen.findByRole('combobox', { name: /agent/i });
    await waitFor(() => expect(agentPicker).toHaveTextContent('Default'));

    hubHolds([BUILT_IN_DEFAULT_AGENT, NEW_AGENT], [KEPT]);
    await anotherTabWrites('agent');
    await anotherTabWrites('models');

    await user.click(agentPicker);
    expect(await screen.findByRole('option', { name: /Writer/ })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'model' }));
    expect(await screen.findAllByRole('button', { name: /^Kept model/ })).not.toHaveLength(0);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Switched off model/ })).not.toBeInTheDocument()
    );
  });
});
