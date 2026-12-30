/**
 * Unit tests for ProviderSettingsPage component.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { providerSettingsKeys } from '../../../src/features/settings/providers/queries';
import { render } from '../../support/harness/render';
import {
  advanceTimersByTimeAsync,
  useFakeTimers as installFakeTimers,
} from '../../support/harness/timers';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { routerWithLinkStub } from '../../support/mocks/router';

const routeParams = { provider: 'deepseek' };

// Registered before the subject is imported: `mock.module` is not hoisted and
// static imports are, so the subject has to come in afterwards to bind to it.
void mock.module(
  '@tanstack/react-router',
  await routerWithLinkStub({ useParams: () => routeParams })
);

const { ProviderSettingsPage } =
  await import('../../../src/features/settings/providers/components/ProviderSettingsPage');

const DEEPSEEK_DESCRIPTOR = {
  provider: 'deepseek',
  displayName: 'DeepSeek',
  scope: 'provider',
  reasoning: {
    supportedEfforts: ['high', 'max'],
    defaultEffort: 'high',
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
  maxOutputTokensLimit: 64000,
  settings: {
    provider: 'deepseek',
    thinkingEnabled: true,
    reasoningEffort: 'high',
    maxToolIterations: 15,
    providerCompactionEnabled: true,
  },
  deprecated: false,
};

/**
 * Renders the page under the shared harness while handing its query client back
 * to the test, so a realtime invalidation can be replayed against it.
 */
let capturedQueryClient: QueryClient | undefined;

function ProviderSettingsPageProbe() {
  capturedQueryClient = useQueryClient();
  return <ProviderSettingsPage />;
}

describe('ProviderSettingsPage', () => {
  const fetchScenario = installFetchScenario();

  beforeEach(() => {
    routeParams.provider = 'deepseek';
  });

  it('shows loading state', () => {
    // Don't respond — keep loading
    render(<ProviderSettingsPage />);
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });

  it('shows error state when provider is not found', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      status: 404,
      body: { error: 'Provider not found' },
    });

    render(<ProviderSettingsPage />);

    const retryButton = await screen.findByText(/retry/i);
    expect(retryButton).toBeInTheDocument();
  });

  it('renders provider name and back button', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    expect(screen.getByText(/back to providers/i)).toBeInTheDocument();
  });

  it('shows no switch for a field the provider requests do not carry', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: {
        ...DEEPSEEK_DESCRIPTOR,
        reasoning: { ...DEEPSEEK_DESCRIPTOR.reasoning, thinkingToggleSupported: false },
        reasoningEffortSupported: false,
        parallelToolCallsSupported: false,
        providerCompactionSupported: false,
      },
    });

    render(<ProviderSettingsPage />);

    await screen.findByRole('spinbutton', { name: /max tool iterations/i });
    for (const text of ['Reasoning effort', 'Parallel tool calls', 'Provider-side compaction']) {
      expect(screen.queryByText(text)).not.toBeInTheDocument();
    }
    // A section with nothing left in it has no heading either.
    expect(screen.queryByText('Reasoning and thinking')).not.toBeInTheDocument();
    expect(screen.queryByText('Compaction')).not.toBeInTheDocument();
  });

  it('shows parallel tool calls as on while nothing was chosen', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    expect(await screen.findByRole('switch', { name: /parallel tool calls/i })).toBeChecked();
  });

  it('offers no cache preference when the provider leaves no choice', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: { ...DEEPSEEK_DESCRIPTOR, promptCachingSupported: true, promptCachePreferences: [] },
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('Provider-side compaction');
    expect(screen.queryByRole('combobox', { name: 'Prompt cache preference' })).toBeNull();
  });

  it('offers only the cache preferences the provider can honour, and says what "off" misses', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: {
        ...DEEPSEEK_DESCRIPTOR,
        promptCachePreferences: ['auto', 'off'],
        promptCacheAlwaysOnForSomeModels: true,
      },
    });

    render(<ProviderSettingsPage />);

    fireEvent.click(await screen.findByRole('combobox', { name: 'Prompt cache preference' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Auto',
      'Off',
    ]);
    expect(screen.getByText(/some models always cache/i)).toBeInTheDocument();
  });

  it('renders reasoning effort options from descriptor', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    // DeepSeek supports 'high' and 'max'
    await screen.findByText('DeepSeek');
    expect(screen.getByText('High')).toBeInTheDocument();
    expect(screen.getByText('Maximum')).toBeInTheDocument();
  });

  it('does not render unsupported efforts', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    // 'low' and 'medium' are not in DeepSeek's supported efforts
    expect(screen.queryByText('Low')).not.toBeInTheDocument();
    expect(screen.queryByText('Medium')).not.toBeInTheDocument();
  });

  it('renders thinking toggle when supported', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    expect(screen.getByLabelText(/enable thinking/i)).toBeInTheDocument();
  });

  it('says that some models keep thinking only when the descriptor does', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: {
        ...DEEPSEEK_DESCRIPTOR,
        reasoning: { ...DEEPSEEK_DESCRIPTOR.reasoning, thinkingAlwaysOnForSomeModels: true },
      },
    });
    const { unmount } = render(<ProviderSettingsPage />);
    expect(await screen.findByText(/some models always think/i)).toBeInTheDocument();
    unmount();

    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });
    render(<ProviderSettingsPage />);
    await screen.findByLabelText(/enable thinking/i);
    expect(screen.queryByText(/some models always think/i)).not.toBeInTheDocument();
  });

  it('renders tool configuration when tools are supported', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    const iterInputs = screen.getAllByLabelText(/max tool iterations/i);
    expect(iterInputs.length).toBeGreaterThanOrEqual(1);
  });

  it('hides max output tokens for a provider that takes no limit', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: { ...DEEPSEEK_DESCRIPTOR, maxOutputTokensLimit: null },
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    expect(screen.getByLabelText(/max tool iterations/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/max output tokens/i)).not.toBeInTheDocument();
  });

  it('renders max output tokens for a provider that takes a limit', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    expect(screen.getByLabelText(/max output tokens/i)).toBeInTheDocument();
    expect(screen.getByText('Reasoning and thinking')).toBeInTheDocument();
    expect(screen.getByText('Tool configuration')).toBeInTheDocument();
  });

  it('does not render explicit save actions', async () => {
    fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
      body: DEEPSEEK_DESCRIPTOR,
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('DeepSeek');
    expect(screen.queryByText('Save')).not.toBeInTheDocument();
    expect(screen.queryByText('Cancel')).not.toBeInTheDocument();
    expect(screen.queryByText(/reset/i)).not.toBeInTheDocument();
  });

  /**
   * The settings realtime channel refetches this descriptor when any tab writes
   * provider settings, so the controls have to follow a descriptor they did not
   * ask for — otherwise the section keeps showing what it loaded with and the
   * next local edit PUTs that whole stale form back over the remote change.
   */
  describe('remote descriptor changes', () => {
    /** Exposes the harness query client so a realtime invalidation can be replayed. */
    function renderWithQueryClient() {
      capturedQueryClient = undefined;
      const view = render(<ProviderSettingsPageProbe />);
      const queryClient = capturedQueryClient;
      if (!queryClient) throw new Error('Expected a query client from the harness');
      return { ...view, queryClient };
    }

    async function refreshDescriptor(queryClient: QueryClient) {
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: providerSettingsKeys.detail('deepseek'),
        });
        // `invalidateQueries` resolves once the refetch has landed in the cache,
        // but React Query announces it through `notifyManager`'s own
        // `setTimeout(callback, 0)`. Yielding one macrotask inside this `act`
        // is what turns that announcement into a render — without it the cache
        // holds the new descriptor while the controls still show the old one,
        // and the `waitFor` below never sees it change.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    it('reflects a descriptor refreshed by another tab', async () => {
      fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
        body: DEEPSEEK_DESCRIPTOR,
      });

      const { queryClient } = renderWithQueryClient();

      await screen.findByText('DeepSeek');
      expect(screen.getByLabelText(/enable thinking/i)).toBeChecked();

      fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
        body: {
          ...DEEPSEEK_DESCRIPTOR,
          settings: { ...DEEPSEEK_DESCRIPTOR.settings, thinkingEnabled: false },
        },
      });
      await refreshDescriptor(queryClient);

      await waitFor(() => expect(screen.getByLabelText(/enable thinking/i)).not.toBeChecked());
    });

    it('keeps a local edit made while the descriptor was refreshing', async () => {
      fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
        body: DEEPSEEK_DESCRIPTOR,
      });

      const { queryClient } = renderWithQueryClient();

      await screen.findByText('DeepSeek');

      // The user turns thinking off locally; the remote change raises the
      // iteration cap, a field they have not touched.
      fireEvent.click(screen.getByLabelText(/enable thinking/i));

      // The edit autosaves on a debounce. Register that PUT: with no response
      // for it the request rejects, the editor rolls back to the server state,
      // and the toggle goes back on for a reason that has nothing to do with
      // the remote refresh this test is about.
      fetchScenario.respondWithJson('PUT', '/api/settings/providers/deepseek', {
        body: {
          ...DEEPSEEK_DESCRIPTOR,
          settings: { ...DEEPSEEK_DESCRIPTOR.settings, thinkingEnabled: false },
        },
      });

      fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
        body: {
          ...DEEPSEEK_DESCRIPTOR,
          settings: { ...DEEPSEEK_DESCRIPTOR.settings, maxToolIterations: 30 },
        },
      });
      await refreshDescriptor(queryClient);

      // Adopting the remote form wholesale would put the toggle back on under
      // the user's hand.
      expect(screen.getByLabelText(/enable thinking/i)).not.toBeChecked();
    });
  });

  /**
   * The whole form is one PUT, sent 300 ms after the last edit. The flush on
   * unmount used to run on every render, which sent each edit at once and then
   * again when the timer fired.
   */
  describe('autosave', () => {
    /** PUT bodies in the order they were sent; each PUT waits for `answer()`. */
    function holdPuts() {
      const bodies: Array<Partial<typeof DEEPSEEK_DESCRIPTOR.settings>> = [];
      let settings = DEEPSEEK_DESCRIPTOR.settings;
      const answers: Array<() => void> = [];
      const scenarioFetch = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== 'PUT') return scenarioFetch(input, init);
        const body = JSON.parse(init.body as string) as Partial<typeof settings>;
        bodies.push(body);
        // The hub merges the body into what it holds.
        settings = { ...settings, ...body };
        const stored = settings;
        return new Promise<Response>((resolve) => {
          answers.push(() => resolve(Response.json({ ...DEEPSEEK_DESCRIPTOR, settings: stored })));
        });
      }) as typeof fetch;
      return {
        bodies,
        async answer() {
          const next = answers.shift();
          if (!next) throw new Error('(autosave): expected an open PUT | received: none');
          await act(async () => {
            next();
            await advanceTimersByTimeAsync(10);
          });
        },
      };
    }

    async function renderLoadedPage() {
      fetchScenario.respondWithJson('GET', '/api/settings/providers/deepseek', {
        body: DEEPSEEK_DESCRIPTOR,
      });
      const puts = holdPuts();
      const view = render(<ProviderSettingsPage />);
      await screen.findByText('DeepSeek');
      installFakeTimers();
      return { ...view, puts };
    }

    const waitOutDebounce = () => act(() => advanceTimersByTimeAsync(350));

    it('sends one PUT for one toggle, after the debounce', async () => {
      const { puts, unmount } = await renderLoadedPage();

      fireEvent.click(screen.getByLabelText(/enable thinking/i));
      expect(puts.bodies).toHaveLength(0);
      await waitOutDebounce();
      expect(puts.bodies).toHaveLength(1);
      await puts.answer();
      await waitOutDebounce();
      unmount();

      expect(puts.bodies.map((body) => body.thinkingEnabled)).toEqual([false]);
    });

    it('saves a typed number once it is complete', async () => {
      const { puts } = await renderLoadedPage();
      const iterations = screen.getByLabelText(/max tool iterations/i);

      for (const value of ['', '1', '12', '120']) {
        fireEvent.change(iterations, { target: { value } });
        await waitOutDebounce();
      }
      expect(puts.bodies).toHaveLength(0);
      fireEvent.blur(iterations);
      await waitOutDebounce();

      expect(puts.bodies.map((body) => body.maxToolIterations)).toEqual([120]);
      await puts.answer();
    });

    it('treats an emptied output token limit as no limit', async () => {
      const { puts } = await renderLoadedPage();
      const limit = screen.getByLabelText(/max output tokens/i);

      fireEvent.change(limit, { target: { value: '99999999' } });
      fireEvent.blur(limit);
      await waitOutDebounce();
      await puts.answer();
      fireEvent.change(limit, { target: { value: '' } });
      fireEvent.blur(limit);
      await waitOutDebounce();
      await puts.answer();

      expect(
        puts.bodies.map((body) => (body as { maxOutputTokens?: number | null }).maxOutputTokens)
      ).toEqual([DEEPSEEK_DESCRIPTOR.maxOutputTokensLimit, null]);
    });

    it('flushes an edit on unmount without waiting for the debounce', async () => {
      const { puts, unmount } = await renderLoadedPage();

      fireEvent.click(screen.getByLabelText(/enable thinking/i));
      unmount();
      // The request leaves a few microtasks after the flush, long before 300 ms.
      await advanceTimersByTimeAsync(1);

      expect(puts.bodies.map((body) => body.thinkingEnabled)).toEqual([false]);
    });

    it('sends an edit made during a save after that save when the page closes', async () => {
      const { puts, unmount } = await renderLoadedPage();

      fireEvent.click(screen.getByLabelText(/enable thinking/i));
      await waitOutDebounce();
      fireEvent.click(screen.getByText('Maximum'));
      unmount();
      expect(puts.bodies).toHaveLength(1);
      await puts.answer();

      expect(puts.bodies).toEqual([
        { thinkingEnabled: false },
        { thinkingEnabled: false, reasoningEffort: 'max' },
      ]);
    });
  });

  it('shows the deprecation notice instead of runtime controls', async () => {
    routeParams.provider = 'cursor';
    fetchScenario.respondWithJson('GET', '/api/settings/providers/cursor', {
      body: {
        ...DEEPSEEK_DESCRIPTOR,
        provider: 'cursor',
        displayName: 'Cursor',
        deprecated: true,
      },
    });

    render(<ProviderSettingsPage />);

    await screen.findByText('Cursor');
    expect(screen.getByText('Legacy')).toBeInTheDocument();
    expect(screen.getByText(/no longer runs this provider/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/enable thinking/i)).not.toBeInTheDocument();
  });
});
