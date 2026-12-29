import { focusManager, QueryClient } from '@tanstack/react-query';

import { registerCapabilityInvalidationSources } from '@/features/chat/hooks/capability-invalidation';
import { queryRetryDelay, shouldRetryQuery } from '@/lib/environment-unavailable';

export const queryClient = new QueryClient({
  defaultOptions: {
    // A hub on this machine answers without a network, so a request is always sent.
    // Paused, it would keep a dialog locked on a write that never starts.
    mutations: { networkMode: 'always' },
    queries: {
      networkMode: 'always',
      // One retry, except where the hub says an environment will not come back
      // by itself; a transient `ENVIRONMENT_UNAVAILABLE` waits for the hub's own
      // backoff instead of landing inside it. See `@/lib/environment-unavailable`.
      retry: shouldRetryQuery,
      retryDelay: queryRetryDelay,
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
      // Every polled query in the app (observability at 5s, runtime health at
      // 15s, ChatGPT usage at 60s) inherits this: an interval must not keep a
      // hidden tab requesting. This is TanStack Query's default; pinned here so
      // a library default change cannot silently start background polling.
      refetchIntervalInBackground: false,
      staleTime: 1000 * 30,
    },
  },
});

// TanStack Query listens to `visibilitychange` only, which stays silent when
// somebody returns from a window beside the browser. `focus` covers that. It does
// not bubble, so focus moving between elements of the page never reaches `window`.
// Only queries with `refetchOnWindowFocus` read again, and a read already in
// flight is joined rather than repeated.
focusManager.setEventListener((handleFocus) => {
  if (typeof window === 'undefined') return undefined;
  const listener = () => handleFocus();
  window.addEventListener('visibilitychange', listener);
  window.addEventListener('focus', listener);
  return () => {
    window.removeEventListener('visibilitychange', listener);
    window.removeEventListener('focus', listener);
  };
});

registerCapabilityInvalidationSources(queryClient);
