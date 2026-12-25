/* global document */

import { RouterProvider } from '@tanstack/react-router';
import { domAnimation, LazyMotion } from 'motion/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { AccountGate } from './components/layout/AccountGate';
import { StartupSpinner } from './components/layout/StartupSpinner';
import { useFirstLoad } from './hooks/use-first-load';
import { authClient } from './lib/auth-client';
import { setAuthNavigate } from './lib/auth-navigate';
import { preloadStartupLocale } from './lib/locale-dictionaries';
import { queryClient } from './lib/query-client';
import { router } from './router';
import './index.css';
// Eager, not from `TerminalView.tsx` (which is lazy-loaded): a CSS file
// reachable only through a dynamic `import()` becomes a second stylesheet
// `build.ts` refuses to ship, because nothing in this bundler injects a
// `<link>` for a lazy chunk's own CSS the way a dev server would.
import '@xterm/xterm/css/xterm.css';

// Before the first render, so a non-English dictionary chunk downloads
// alongside the session request instead of after it.
void preloadStartupLocale();

setAuthNavigate(
  () => {
    void router.navigate({ to: '/login' }).catch((error) => {
      console.error('Failed to navigate to login:', error);
    });
  },
  async () => {
    const { session } = authClient.$store.atoms;
    await session.get().refetch();
    return Boolean(session.get().data);
  }
);

function App() {
  const { data: session, isPending } = authClient.useSession();

  if (useFirstLoad(isPending)) return <StartupSpinner />;

  return (
    <AccountGate userId={session?.user?.id}>
      <RouterProvider
        router={router}
        context={{
          auth: {
            isAuthenticated: !!session?.user,
            user: session?.user ?? null,
            isPending: false,
          },
          queryClient,
        }}
      />
    </AccountGate>
  );
}

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Root element #root not found');
createRoot(rootElement).render(
  <StrictMode>
    <LazyMotion strict features={domAnimation}>
      <App />
    </LazyMotion>
  </StrictMode>
);
