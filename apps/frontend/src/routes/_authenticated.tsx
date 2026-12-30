import { onboardingFor } from '@mangostudio/shared/app-settings';
import { isOnboardingComplete } from '@mangostudio/shared/onboarding';
import {
  createFileRoute,
  Outlet,
  redirect,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router';
import * as motion from 'motion/react-m';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';

import { BootstrapErrorPanel } from '@/components/layout/BootstrapErrorPanel';
import { Header } from '@/components/layout/Header';
import { Layout } from '@/components/layout/Layout';
import { Spinner } from '@/components/ui/Spinner';
import { BootstrapShellContent } from '@/features/bootstrap/BootstrapShellContent';
import { isAuthFailure, loadShellBootstrap } from '@/features/bootstrap/shell-bootstrap';
import { useShellBootstrap } from '@/features/bootstrap/use-shell-bootstrap';
import { selectTranscriptIsEmpty, useChatHasTurns } from '@/features/chat/hooks/use-chat-has-turns';
import {
  useChatActivity,
  useMessagesQuery,
  useTranscriptFollowsWaits,
} from '@/features/chat/queries';
import { CommandPaletteHost } from '@/features/command-palette/CommandPaletteHost';
import { useCommandPalette } from '@/features/command-palette/use-command-palette';
import { EnvironmentSelector } from '@/features/environments/components/EnvironmentSelector';
import { UpdateBanner } from '@/features/environments/machine/components/UpdateBanner';
import { useEnvironmentEntitiesQuery } from '@/features/environments/queries';
import { ExternalDisclosureGate } from '@/features/external-agents/ExternalDisclosureGate';
import { ExternalWorkspaceTrustGate } from '@/features/external-agents/ExternalWorkspaceTrustGate';
import { HeaderQuotaPill } from '@/features/external-agents/HeaderQuotaPill';
import { RunnerSelectorContainer } from '@/features/external-agents/RunnerSelectorContainer';
import { useGalleryFreshness } from '@/features/gallery/queries';
import { environmentAlerts } from '@/features/home/lib/environment-health';
import { appSettingsQueryOptions } from '@/features/settings/app/queries';
import { ChooseWorkdirButton } from '@/features/workspace/components/ChooseWorkdirButton';
import { WorkspaceBreadcrumb } from '@/features/workspace/components/WorkspaceBreadcrumb';
import {
  useBatchedGitSummaries,
  useRepoRealtimeInvalidation,
} from '@/features/workspace/hooks/use-git-state';
import { useAppState } from '@/hooks/use-app-state';
import { useI18n } from '@/hooks/use-i18n';
import { activePageForPath } from '@/lib/active-page';
import { AppContext } from '@/lib/app-context';
import { isNewChatShortcut } from '@/lib/keyboard';
import { useRouteEntrance } from '@/lib/motion/use-route-entrance';

export const Route = createFileRoute('/_authenticated')({
  /**
   * Two gates, in order, before any of the application's own data is asked for.
   *
   * Authentication first, then setup: someone who has not finished first-run
   * setup is sent to `/welcome` with the page they wanted preserved, so
   * finishing (or skipping) puts them exactly where they were going. The check
   * lives here rather than in the loader because a redirect decided after the
   * loader would have paid for the whole bootstrap first — and because the
   * loader's data is what setup exists to make work.
   *
   * `/welcome` is a sibling route, not a child, so this cannot redirect to
   * itself. A settings request that fails throws instead of redirecting: the
   * `errorComponent` below offers a retry, and guessing "not set up" from a
   * failed read would restart a wizard the person already finished. The one
   * exception is a rejected session, which is an authentication outcome and
   * goes to `/login` like the check above it.
   */
  beforeLoad: async ({ context, location }) => {
    if (!context.auth.isAuthenticated) {
      redirect({
        to: '/login',
        search: { redirect: location.href },
        throw: true,
      });
    }

    const settings = await context.queryClient
      .ensureQueryData(appSettingsQueryOptions())
      .catch((error: unknown) => {
        if (isAuthFailure(error)) {
          redirect({ to: '/login', search: { redirect: location.href }, throw: true });
        }
        throw error;
      });
    if (!isOnboardingComplete(onboardingFor(settings))) {
      redirect({ to: '/welcome', search: { redirect: location.href }, throw: true });
    }
  },
  /**
   * The shell's own data, each piece settled on its own — and only the chat
   * list waited for.
   *
   * App settings is not here: `beforeLoad` already holds it, because the gate
   * cannot be decided without it. The chat list names the chat the first
   * screen opens, so it is awaited, and that chat's transcript is requested
   * the moment it lands. The model catalog and agent settings start alongside
   * it without holding the first screen back: after a hub restart the catalog
   * waits on provider discovery. Their readers show loading states, and the
   * composer does not send until the catalog has answered.
   *
   * A refused request among them must not take navigation down with it — so
   * this never throws for one. The failure stays in the query cache, where the
   * layout reads it and swaps the page for the bootstrap panel. Only a
   * rejected session leaves here, through the auth boundary.
   */
  loader: async ({ context: { queryClient }, location }) => {
    const { authFailure } = await loadShellBootstrap(queryClient);
    if (authFailure) {
      redirect({ to: '/login', search: { redirect: location.href }, throw: true });
    }
  },
  component: AuthenticatedLayout,
  errorComponent: BootstrapErrorPanel,
});

/** Before the sidebar has reported a window, no chat is in view. */
const NO_CHAT_IDS: readonly string[] = [];

/** What the shell shows while a lazy page's chunk is on its way. */
function RouteFallback() {
  const { t } = useI18n();
  return (
    <div className="flex items-center justify-center h-full">
      <Spinner size="lg" label={t.common.loading} />
    </div>
  );
}

function AuthenticatedLayout() {
  const { auth } = Route.useRouteContext();
  const navigate = useNavigate();
  const app = useAppState();
  const routerState = useRouterState();
  const currentPath = routerState.location.pathname;
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const commandPalette = useCommandPalette();
  const activePage = activePageForPath(currentPath);
  const routeEntrance = useRouteEntrance(activePage);
  // Git badges are asked for only the sidebar rows in view (plus a lookahead),
  // not every chat in the account: each id costs a `git status` on its host.
  // The sidebar reports the ids once its scroll window settles, as a state
  // value, so the hook sees the same array on every one of this layout's
  // re-renders and bails out on the reference.
  const [gitChatIdsInView, setGitChatIdsInView] = useState<readonly string[]>(NO_CHAT_IDS);
  const chatActivity = useChatActivity();
  useTranscriptFollowsWaits(
    app.currentChatId,
    app.currentChatId !== null && chatActivity?.get(app.currentChatId) === 'waiting',
    app.isReplyStreamedHere
  );
  const gitSummaries = useBatchedGitSummaries(gitChatIdsInView, { includeCached: true });
  // A commit, push or pull request from any chat in a repository, or from a
  // linked worktree of it, refreshes the badges of the rows in that repository.
  useRepoRealtimeInvalidation(gitChatIdsInView, gitSummaries);
  // The same rule the hub's health card applies, at the one scope a nav badge
  // can have: no chat, so no "the machine this session runs on is offline"
  // warning — only machines that actually reported a fault. Reads the list the
  // runner selector already holds, so the badge costs no request and no probe.
  const environments = useEnvironmentEntitiesQuery().data;
  const environmentAlertCount = useMemo(
    () => environmentAlerts(environments ?? [], null).length,
    [environments]
  );
  // The first prompt settles the chat's identity — environment, workdir,
  // runner — so past it the header's selectors read rather than choose. The
  // lock is deliberately UI-level: the server keeps accepting repoints because
  // forking, session adoption and summarize-to-new-chat write through the same
  // endpoint.
  const chatHasTurns = useChatHasTurns(app.currentChatId);
  // A chat from a version without folders. An empty chat is not one: it is asked for
  // a folder, or gets the default, as soon as it opens.
  const { data: isTranscriptEmpty } = useMessagesQuery(app.currentChatId, selectTranscriptIsEmpty);
  const isFolderlessChat =
    app.currentEnvironmentId !== null && !app.currentWorkdir && isTranscriptEmpty === false;
  const bootstrap = useShellBootstrap();
  useGalleryFreshness();

  // New chat keeps its own chord rather than living in the palette's registry:
  // it is the one action worth reaching without reading a list first. Some
  // browsers reserve mod+N for themselves and never deliver it — the sidebar
  // button stays the reliable path.
  //
  // Read through a ref, not a dependency: `useChats()` hands back a fresh object
  // every render, so `handleNewChat` never memoizes and a dependency on it would
  // re-register the window listener once per render.
  const handleNewChatRef = useRef(app.handleNewChat);
  handleNewChatRef.current = app.handleNewChat;
  const closeCommandPalette = commandPalette.close;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !isNewChatShortcut(event)) return;
      event.preventDefault();
      // The palette shows this chord on its own new-chat row, but the chord
      // lands here, not on the row's close-and-run wrapper — the palette input
      // has focus and the event bubbles to the window. Closing here keeps the
      // promise the row makes: the overlay must not stay up over the chat the
      // chord just created. Unconditional because closing a closed palette is
      // a bailed-out setState.
      closeCommandPalette();
      void handleNewChatRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeCommandPalette]);

  if (!auth.isAuthenticated) {
    void navigate({ to: '/login' });
    return null;
  }

  // A session the server rejected on a retry: the API client is already on its
  // way to `/login`, and nothing protected stays on screen under a generic
  // error while it gets there.
  if (bootstrap.isAuthFailure) return null;

  return (
    <AppContext value={app}>
      <Layout
        currentPage={activePage}
        onNavigate={(page) => app.handleNavigate(page)}
        chats={app.chats}
        chatPaging={app.chatPaging}
        chatSearch={app.chatSearch}
        onSearchTextChange={app.setChatSearchText}
        pinnedChat={app.pinnedChat}
        currentChatId={app.currentChatId}
        onSelectChat={app.handleSelectChat}
        onUpdateChatTitle={(chatId, title) => void app.handleRenameChat(chatId, title)}
        onDeleteChat={app.deleteChat}
        onNewChat={() => void app.handleNewChat()}
        contextCache={app.contextCache}
        chatActivity={chatActivity}
        gitSummaries={gitSummaries}
        onGitRowsInViewChange={setGitChatIdsInView}
        environmentAlertCount={environmentAlertCount}
        isMobileOpen={isMobileSidebarOpen}
        onMobileClose={() => setIsMobileSidebarOpen(false)}
        width={app.settings.workspaceSettings.chatSidebarWidth}
        onWidthChange={app.settings.setChatSidebarWidth}
      >
        <Header
          currentPage={activePage}
          onNewChat={() => void app.handleNewChat()}
          onNavigateToSettings={() => app.handleNavigate('settings')}
          runnerSelector={<RunnerSelectorContainer />}
          environmentSelector={
            // The chat's machine, moved up from the composer: it names the
            // session rather than the turn, and the header is where the rest of
            // the session's identity (runner, folder, branch) already lives.
            activePage === 'chat' && app.currentChatId && app.currentEnvironmentId ? (
              <EnvironmentSelector
                environmentId={app.currentEnvironmentId}
                locked={app.isGenerating || chatHasTurns}
                ownPhoneRow
                onEnvironmentChange={(environmentId) =>
                  app.updateChat(app.currentChatId as string, { environmentId })
                }
              />
            ) : undefined
          }
          workspaceContext={
            // Gated on a workdir for the same reason the workspace rail gates the
            // Git panel on one: without it the breadcrumb still pays for a
            // `git/state` request and a realtime subscription per chat, and then
            // renders nothing because there is no repository to name.
            activePage === 'chat' && app.currentChatId && app.currentWorkdir ? (
              <WorkspaceBreadcrumb
                chatId={app.currentChatId}
                workdir={app.currentWorkdir}
                // Withheld rather than disabled once turns exist: a breadcrumb
                // that stops being a button reads as the fact it now is.
                {...(chatHasTurns ? {} : { onChangeWorkdir: app.openWorkdirPicker })}
              />
            ) : activePage === 'chat' && isFolderlessChat && !app.isGenerating ? (
              <ChooseWorkdirButton onClick={app.openWorkdirPicker} />
            ) : undefined
          }
          quotaPill={activePage === 'chat' ? <HeaderQuotaPill /> : undefined}
          onOpenCommandPalette={commandPalette.open}
          onMobileMenuToggle={() => setIsMobileSidebarOpen((v) => !v)}
        />

        {/* Above every page, not inside one: the hub this whole session runs
            on is what may be out of date, not whichever route happens to be
            open. */}
        <UpdateBanner />

        {/* Keyed on the page rather than the pathname, so switching chats — or
            settings tabs — changes nothing here. Only a move between top-level
            destinations remounts this and plays the fade.

            Except the first mount: the shell has only just painted, and
            fading the first page up from opacity 0 would hold back the first
            useful screen — the composer — for the whole fade. That "first"
            is remembered here in the layout, not on this re-keyed element.

            No `AnimatePresence`: with one, the outgoing page would stay mounted
            for the length of its exit, holding a second copy of its queries and
            realtime subscriptions open. Re-keying instead unmounts it on the
            same tick React swaps the route, so the new page fades up over the
            shell with nothing lingering behind it and rapid navigation cannot
            stack exits.

            Opacity only, deliberately. A `transform` here would make this the
            containing block for every `position: fixed` descendant, and the
            pages below hold ~28 of them — dialogs, wizards, the gallery
            lightbox — none of which are portaled out. */}
        <motion.div
          key={activePage}
          initial={routeEntrance.initial}
          animate={routeEntrance.animate}
          transition={routeEntrance.transition}
          className="flex-1 min-h-0 overflow-hidden flex flex-col"
          data-testid="route-container"
        >
          {/* A shell request that failed replaces the page, not the shell. */}
          <BootstrapShellContent bootstrap={bootstrap}>
            <Suspense fallback={<RouteFallback />}>
              <Outlet />
            </Suspense>
          </BootstrapShellContent>
        </motion.div>

        {/* Mounted once, above every page: the send it gates can be raised from
            the composer on any of them, and the answer belongs to the workspace
            rather than to the view. */}
        <ExternalWorkspaceTrustGate />
        <ExternalDisclosureGate permissionLevel={app.runnerPermissions.level} />
        <CommandPaletteHost open={commandPalette.isOpen} onClose={commandPalette.close} />
      </Layout>
    </AppContext>
  );
}
