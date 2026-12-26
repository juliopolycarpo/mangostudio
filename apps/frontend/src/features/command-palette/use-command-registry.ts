/**
 * Everything the open palette can offer, assembled from caches the shell
 * already holds.
 *
 * Mounted only while the palette is open — the host renders nothing otherwise —
 * so the environments list and external-agent discovery are paid for by opening
 * it, not by every page load. The newest page of the chat list is already warm
 * from the authenticated route's loader, which is why sessions never show a
 * skeleton; the older ones are found by searching the hub for what is typed.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import { useNavigate } from '@tanstack/react-router';
import { useMemo, useRef, useState } from 'react';

import { useChatHasTurns } from '@/features/chat/hooks/use-chat-has-turns';
import { useChatSearch } from '@/features/chat/queries';
import type { CommandItem } from '@/features/command-palette/lib/command-item';
import { actionCommands } from '@/features/command-palette/sources/action-commands';
import { environmentCommands } from '@/features/command-palette/sources/environment-commands';
import { navigateCommands } from '@/features/command-palette/sources/navigate-commands';
import { sessionCommands } from '@/features/command-palette/sources/session-commands';
import { useEnvironmentEntitiesQuery } from '@/features/environments/queries';
import { environmentScopeRoute } from '@/features/environments/use-environment-scope';
import { useExternalAccountLimits } from '@/features/external-agents/use-external-account-limits';
import {
  externalAgentSelectable,
  useExternalAgents,
} from '@/features/external-agents/useExternalAgents';
import { useCachedGithubWriteAccess } from '@/features/github/hooks/use-github-write-access';
import { requestGithubCreatePr } from '@/features/github/lib/github-panel-request';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { requestNewTerminalSession } from '@/features/terminal/terminal-panel-request';
import { isWorkspacePanelVisible } from '@/features/workspace/rail/panel-registry';
import { requestRailPanel } from '@/features/workspace/rail/rail-panel-request';
import { useI18n } from '@/hooks/use-i18n';
import { useTheme } from '@/hooks/use-theme';
import { useApp } from '@/lib/app-context';
import { newChatShortcutHint } from '@/lib/keyboard';

export interface CommandRegistry {
  readonly items: readonly CommandItem[];
  /** True while a source is still filling in; the palette shows a skeleton row. */
  readonly isLoading: boolean;
}

/**
 * @param onRun Closes the palette. Every row runs through it, so no provider
 *   has to remember to dismiss and none can leave the overlay over the page it
 *   just navigated to.
 * @param query What the palette's input holds; searched on the hub for sessions
 *   beyond the loaded pages. Blank searches nothing.
 */
export function useCommandRegistry(onRun: () => void, query = ''): CommandRegistry {
  const app = useApp();
  const { t, locale } = useI18n(settingsMessages);
  const navigate = useNavigate();
  const { resolvedTheme, setConfig } = useTheme();
  // `currentEnvironmentId` is null exactly when no chat exists, and a null id
  // disables discovery — which would hide every "New chat with …" row from the
  // one user who has nothing *but* those rows to start from. A new chat always
  // starts on the local machine, so local is where its runners would have to be
  // discovered anyway.
  const external = useExternalAgents(app.currentEnvironmentId ?? LOCAL_ENVIRONMENT_ID);
  const environmentsQuery = useEnvironmentEntitiesQuery();

  // The data the rows are built from, named individually so the memo below can
  // depend on it without depending on the shell object that carries it. Each of
  // these is a query result or derived from one, so it changes when the rows
  // would actually differ.
  // `isGenerating` flips at turn boundaries, not per streamed token, so keying
  // the memo on it does not reintroduce the per-token rebuild the ref below
  // exists to avoid.
  const { agents, chats: loadedChats, currentChatId, isGenerating } = app;
  const chatHasTurns = useChatHasTurns(currentChatId);
  const chatHasWorkdir = Boolean(app.currentWorkdir);

  // The shell holds the newest pages of the chat list, but the palette finds a
  // session by typing, so what is typed is also searched on the hub: a session
  // outside the loaded pages is offered without reading every page on opening.
  // A refused search leaves the loaded sessions, which the ranking still filters.
  const chatSearch = useChatSearch(query);
  const found = chatSearch.chats;
  const chats = useMemo(() => {
    if (found.length === 0) return loadedChats;
    const loadedIds = new Set(loadedChats.map((chat) => chat.id));
    return [...loadedChats, ...found.filter((chat) => !loadedIds.has(chat.id))];
  }, [loadedChats, found]);
  // Settings, not availability: the panel's own gate is a chat, which the rows
  // already require. Read here rather than passed in, because the palette is
  // mounted beside the rail and not by it.
  const githubPanelVisible = isWorkspacePanelVisible(
    'github',
    app.settings.workspaceSettings.sidePanel
  );
  // The panel's own answer about writing, read from the cache it fills. Only a
  // known refusal hides the row: before the panel has read the list there is no
  // answer, and the panel then declines the request itself.
  const githubCreatePrAllowed = useCachedGithubWriteAccess(currentChatId) !== 'refused';
  const terminalPanelVisible = isWorkspacePanelVisible(
    'terminal',
    app.settings.workspaceSettings.sidePanel
  );

  // The active runner's quota, on the same identity-guarded entry the header
  // pill and the selector chip share — so refreshing from the palette lights
  // their spinner instead of racing a second read of the same account.
  const activeDescriptor =
    (app.runner.kind === 'external' && external.find(app.runner.targetId)) || null;
  const quotaDescriptor = activeDescriptor?.capabilities.accountUsage ? activeDescriptor : null;
  const { refresh: refreshQuota, refreshing: quotaRefreshing } =
    useExternalAccountLimits(quotaDescriptor);

  // Read once for the palette's whole (short) lifetime. Reading it per render
  // would give every row a different anchor *and* invalidate the memo below on
  // every keystroke, rebuilding three hundred rows to move one timestamp by a
  // millisecond.
  const [nowMs] = useState(() => Date.now());

  // Every handler on the shell is rebuilt on every render — `useAppState`
  // returns a fresh literal, and `useChats` under it does too, so the callbacks
  // cannot be stable however they are memoized. Depending on them directly
  // would rebuild all three hundred rows once per streamed token, precisely
  // during the latency-sensitive path. Reading them at invocation time instead
  // keeps the memo keyed on data alone, and a row still runs the current
  // handler rather than the one captured when the palette opened.
  const appRef = useRef(app);
  appRef.current = app;

  const items = useMemo(() => {
    const sessions = sessionCommands({
      chats,
      badgeLabels: t.sidebar.runner,
      untitledLabel: t.chat.untitled,
      locale,
      nowMs,
      onSelect: (chatId, activation) => {
        onRun();
        appRef.current.handleSelectChat(chatId, activation);
      },
    });

    const actions = actionCommands({
      t,
      // Exactly the filter the runner selector applies: a subagent is not
      // something a chat can be handed to.
      agents: agents.filter((agent) => agent.role === 'primary' || agent.role === 'both'),
      externalAgents: external.agents.filter(
        (descriptor) =>
          externalAgentSelectable(descriptor) &&
          descriptor.unavailableReason !== 'disclosure-required'
      ),
      resolvedTheme,
      hasChat: currentChatId !== null,
      githubPanelVisible,
      githubCreatePrAllowed,
      terminalPanelVisible,
      isGenerating,
      chatHasTurns,
      chatHasWorkdir,
      newChatShortcut: newChatShortcutHint(),
      // Omitted rather than disabled while already running: the shared
      // mutation key only exposes activity through `useIsMutating`, so a
      // second `mutate()` from this row would start a second vendor
      // subprocess instead of joining the one in flight — the same reason
      // the quota pill and the selector chip disable their own controls.
      quotaRefresh:
        quotaDescriptor && !quotaRefreshing
          ? {
              runnerLabel:
                t.externalAgents.target[quotaDescriptor.targetId] ?? quotaDescriptor.targetId,
              run: () => {
                onRun();
                refreshQuota();
              },
            }
          : null,
      onNewChat: () => {
        onRun();
        return appRef.current.handleNewChat();
      },
      onNewChatWithRunner: (runner, environmentId) => {
        onRun();
        return appRef.current.handleNewChatWithRunner(runner, environmentId);
      },
      onToggleTheme: () => {
        onRun();
        setConfig({ appTheme: resolvedTheme === 'dark' ? 'light' : 'dark' });
      },
      onOpenWorkdirPicker: () => {
        onRun();
        // The picker only renders on the chat surface, and the open flag lives
        // on the shell — so navigating first is what makes it appear when the
        // palette was opened from settings or the gallery.
        void navigate({ to: '/' });
        appRef.current.openWorkdirPicker();
      },
      onOpenGithubPanel: async () => {
        onRun();
        // Awaited, unlike the workdir picker's navigation beside it, and the
        // difference matters. That one sets a flag on the shell, which the chat
        // surface reads whenever it mounts. This is a fire-and-forget event the
        // rail can only hear once it is mounted. Awaiting `navigate` resolves
        // just before the chat surface commits, and `rail-panel-request` holds
        // the request for a short window to bridge that gap; an unawaited
        // `navigate` could outlast the window and silently leave the rail on
        // `git`.
        await navigate({ to: '/' });
        requestRailPanel('github');
      },
      onCreateGithubPr: async () => {
        onRun();
        // Same navigation as onOpenGithubPanel, for the same reason. The create
        // request is latched and the rail request windowed; a rail request
        // that goes unheard or is rejected clears the latch, so the two cannot
        // disagree. The latch is armed first: a mounted rail answers
        // synchronously, and a rejection with no latch yet would clear nothing.
        await navigate({ to: '/' });
        requestGithubCreatePr();
        requestRailPanel('github');
      },
      onOpenTerminalPanel: async () => {
        onRun();
        await navigate({ to: '/' });
        requestRailPanel('terminal');
      },
      onNewTerminalSession: async () => {
        onRun();
        await navigate({ to: '/' });
        // Latch first, as for the GitHub create row above.
        requestNewTerminalSession();
        requestRailPanel('terminal');
      },
    });

    const navigation = navigateCommands({
      t,
      navigate: (to) => {
        onRun();
        void navigate({ to });
      },
    });

    const environments = environmentCommands({
      environments: environmentsQuery.data ?? [],
      t,
      onSelect: (environmentId) => {
        onRun();
        void navigate(environmentScopeRoute(environmentId));
      },
    });

    return [...sessions, ...actions, ...navigation, ...environments];
  }, [
    agents,
    chats,
    chatHasTurns,
    chatHasWorkdir,
    currentChatId,
    environmentsQuery.data,
    external.agents,
    githubCreatePrAllowed,
    githubPanelVisible,
    isGenerating,
    locale,
    navigate,
    nowMs,
    onRun,
    refreshQuota,
    quotaRefreshing,
    quotaDescriptor,
    resolvedTheme,
    setConfig,
    t,
    terminalPanelVisible,
  ]);

  return {
    items,
    // Only the two lazily-mounted sources can be cold. Sessions never are, so
    // the skeleton never delays the rows the palette is opened for.
    isLoading: external.isLoading || environmentsQuery.isLoading || chatSearch.isPending,
  };
}
