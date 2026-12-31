import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  render as tlRender,
  renderHook as tlRenderHook,
  type RenderHookOptions,
  type RenderOptions,
} from '@testing-library/react';
import type React from 'react';

import { ToastProvider } from '../../../src/components/ui/Toast';
import { registerCapabilityInvalidationSources } from '../../../src/features/chat/hooks/capability-invalidation';
import { I18nProvider } from '../../../src/hooks/use-i18n';
import { ThemeProvider } from '../../../src/hooks/use-theme';
import { inMemoryLocaleDictionaries } from '../mocks/fake-locale-dictionaries';

const createTestQueryClient = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { networkMode: 'always' },
      queries: {
        networkMode: 'always',
        refetchOnReconnect: true,
        retry: false,
      },
    },
  });
  registerCapabilityInvalidationSources(queryClient);
  return queryClient;
};

function render(ui: React.ReactElement, options?: Omit<RenderOptions, 'wrapper'>) {
  const testQueryClient = createTestQueryClient();
  // Providers go through the `wrapper` option (not inline) so testing-library's
  // `rerender` keeps them mounted across re-renders.
  return tlRender(ui, {
    ...options,
    wrapper: ({ children }) => (
      <QueryClientProvider client={testQueryClient}>
        <ThemeProvider>
          <I18nProvider dictionaries={inMemoryLocaleDictionaries}>
            <ToastProvider>{children}</ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
}

function renderHook<Result, Props>(
  render: (initialProps: Props) => Result,
  options?: Omit<RenderHookOptions<Props>, 'wrapper'>
) {
  const testQueryClient = createTestQueryClient();
  return tlRenderHook(render, {
    ...options,
    wrapper: ({ children }) => (
      <QueryClientProvider client={testQueryClient}>
        <ThemeProvider>
          <I18nProvider dictionaries={inMemoryLocaleDictionaries}>
            <ToastProvider>{children}</ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
}

/**
 * Lets everything React has pending settle inside `act`.
 *
 * Two things in this app resolve after the render that started them: a
 * `lazy()` chunk behind a Suspense boundary (`MarkdownContent`), and React
 * Query announcing a cache change through its own `setTimeout(callback, 0)`.
 * Both land inside the test body on an idle machine and after it in a loaded
 * full-lane run — which prints "not wrapped in act(...)" against a green test
 * and blames whichever file the runner is on.
 *
 * Two timer turns, because React Query only sets its timer once the response has
 * resolved, which is after this function set its own. The second turn is queued
 * behind that timer; with one turn the two race, and a busy machine loses.
 *
 * Call it after a render whose content arrives asynchronously, before
 * asserting. Do not call it while fake timers are installed: a `setTimeout`
 * does not fire on its own then. Use the timer harness there instead.
 */
async function flushAsyncRender(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export * from '@testing-library/react';
export { flushAsyncRender, render, renderHook };

/** Lets a settled promise, such as a lazily loaded dictionary, reach React state. */
export async function settleReactState(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Two flushes, enough for a highlighted code block to start its first draw. */
export async function settleFirstDraw(): Promise<void> {
  await flushAsyncRender();
  await flushAsyncRender();
}
