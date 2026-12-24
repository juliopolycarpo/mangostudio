import { isAgentId } from '@mangostudio/shared/agents';
import type {
  ChatRunnerConfiguration,
  ChatRunnerPermissions,
  ExternalAgentTargetId,
  UpdateChatBody,
} from '@mangostudio/shared/chat';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ChatWithContext } from '@/features/chat/queries';
import { agentSettingsListQueryOptions } from '@/features/settings/agents/queries';

const DEFAULT_AGENT_ID = 'default';
const DEFAULT_RUNNER: ChatRunnerConfiguration = { kind: 'mangostudio', agentId: DEFAULT_AGENT_ID };
/** No choice made. Resolved restrictively server-side, never to a vendor default. */
const EMPTY_PERMISSIONS: ChatRunnerPermissions = {};

interface RunnerSelectionOverride {
  readonly chatId: string | null;
  readonly runner: ChatRunnerConfiguration;
}

interface RunnerPermissionsOverride {
  readonly chatId: string | null;
  readonly permissions: ChatRunnerPermissions;
}

interface UseRunnerSelectionParams {
  readonly currentChatId: string | null;
  readonly currentChat: ChatWithContext | null;
  readonly updateChat: (chatId: string, updates: UpdateChatBody) => Promise<void>;
  readonly defaultWorkdir: string;
  readonly addRecentWorkdir: (workdir: string) => void;
}

export function useRunnerSelection({
  currentChatId,
  currentChat,
  updateChat,
  defaultWorkdir,
  addRecentWorkdir,
}: UseRunnerSelectionParams) {
  const [runnerOverride, setRunnerOverride] = useState<RunnerSelectionOverride | null>(null);
  const [permissionsOverride, setPermissionsOverride] = useState<RunnerPermissionsOverride | null>(
    null
  );
  const [isWorkdirPickerOpen, setWorkdirPickerOpen] = useState(false);
  const agentsQuery = useQuery(agentSettingsListQueryOptions());
  const agents = useMemo(() => agentsQuery.data?.agents ?? [], [agentsQuery.data?.agents]);
  const persistedRunner = currentChat?.runner ?? DEFAULT_RUNNER;
  const activeRunner =
    runnerOverride?.chatId === currentChatId ? runnerOverride.runner : persistedRunner;
  const persistedPermissions = currentChat?.runnerPermissions ?? EMPTY_PERMISSIONS;
  const runnerPermissions =
    permissionsOverride?.chatId === currentChatId
      ? permissionsOverride.permissions
      : persistedPermissions;
  const selectedAgentId = activeRunner.kind === 'mangostudio' ? activeRunner.agentId : null;
  const selectedAgent = useMemo(
    () => agents.find((agent) => agent.id === selectedAgentId) ?? null,
    [agents, selectedAgentId]
  );

  /**
   * The last runner or permission write not yet answered, if any.
   *
   * Held so a send can wait for it. The hub dispatches a turn on the *stored*
   * selection, and this selector writes optimistically, so a turn submitted
   * inside that window would run on the choice the user just replaced.
   *
   * The next write starts after this one, so the hub stores the choices in the
   * order they were made and the last one wins.
   */
  const pendingSelectionWrite = useRef<Promise<boolean> | null>(null);

  /** Resolves to whether the hub stored the write; `onSettled` runs either way. */
  const writeSelection = useCallback(
    (
      chatId: string,
      updates: Pick<UpdateChatBody, 'runner' | 'runnerPermissions'>,
      onSettled: () => void
    ): Promise<boolean> => {
      const send = () => updateChat(chatId, updates);
      const previous = pendingSelectionWrite.current;
      const write = (previous ? previous.then(send) : send())
        .then(
          () => true,
          () => false
        )
        .finally(() => {
          if (pendingSelectionWrite.current === write) pendingSelectionWrite.current = null;
          onSettled();
        });
      pendingSelectionWrite.current = write;
      return write;
    },
    [updateChat]
  );

  /**
   * Shows the choice at once and stores it when there is a chat to store it on.
   *
   * The override lasts only as long as its own write. After a success the chat
   * cache already holds the value, and an override left behind would hide what
   * another tab stores later; after a rejection it would show a choice the chat
   * does not have. A newer override is not this write's to clear.
   */
  const applyRunner = useCallback(
    (chatId: string | null, runner: ChatRunnerConfiguration): Promise<boolean> => {
      const override = { chatId, runner };
      setRunnerOverride(override);
      if (!chatId) return Promise.resolve(false);
      return writeSelection(chatId, { runner }, () =>
        setRunnerOverride((current) => (current === override ? null : current))
      );
    },
    [writeSelection]
  );

  /** {@link applyRunner} for the permission pair. */
  const applyPermissions = useCallback(
    (chatId: string | null, permissions: ChatRunnerPermissions): Promise<boolean> => {
      const override = { chatId, permissions };
      setPermissionsOverride(override);
      if (!chatId) return Promise.resolve(false);
      return writeSelection(chatId, { runnerPermissions: permissions }, () =>
        setPermissionsOverride((current) => (current === override ? null : current))
      );
    },
    [writeSelection]
  );

  /**
   * Settles the open runner and permission writes before the caller acts on
   * the selection.
   *
   * Free unless a write is actually open, which is only the moment right after
   * the picker was used. This closes the dispatch half of the race — the turn
   * runs on the runner the user chose. The label half survives a *rejected*
   * write: the turn header is already on screen by then, and closing that would
   * take the hub naming the runner it actually used on the wire.
   */
  const whenRunnerPersisted = useCallback(async () => {
    await pendingSelectionWrite.current;
  }, []);

  const runnerAgentSelection = useCallback(
    (runner: ChatRunnerConfiguration) => {
      const agentId = runner.kind === 'mangostudio' ? runner.agentId : DEFAULT_AGENT_ID;
      return { agentId, agentName: agents.find((agent) => agent.id === agentId)?.name };
    },
    [agents]
  );

  const setRunnerAgentId = useCallback(
    (agentId: string) => {
      void applyRunner(currentChatId, {
        kind: 'mangostudio',
        agentId: isAgentId(agentId) ? agentId : 'default',
      });
    },
    [applyRunner, currentChatId]
  );

  const setRunnerTarget = useCallback(
    (targetId: ExternalAgentTargetId) => {
      void applyRunner(currentChatId, { kind: 'external', targetId });
    },
    [applyRunner, currentChatId]
  );

  const setRunnerPermissions = useCallback(
    (permissions: ChatRunnerPermissions) => {
      void applyPermissions(currentChatId, permissions);
    },
    [applyPermissions, currentChatId]
  );

  const openWorkdirPicker = useCallback(() => setWorkdirPickerOpen(true), []);
  const closeWorkdirPicker = useCallback(() => setWorkdirPickerOpen(false), []);
  const selectWorkdir = useCallback(
    async (workdir: string) => {
      if (!currentChatId) return;
      await updateChat(currentChatId, { workdir });
      addRecentWorkdir(workdir);
      setWorkdirPickerOpen(false);
    },
    [addRecentWorkdir, currentChatId, updateChat]
  );

  // Every chat carries a runner from creation, so the workdir default fires
  // once per chat the first time it is observed without one, rather than on
  // a mode switch that no longer exists.
  const workdirDefaultedChatIds = useRef(new Set<string>());

  /**
   * How many multi-write chat setups are still in flight; the defaulting
   * effect stands down while any are.
   *
   * Creating a chat on a remote runner is two requests — create, then repoint —
   * and creation publishes a *local* record the effect can observe between
   * them. Acting on it either stamps the hub default onto a chat that is about
   * to be remote (silently the wrong project when a same-named directory exists
   * over there), or marks the id as defaulted so the repointed chat never gets
   * its picker. State rather than a ref so releasing the hold re-renders and
   * the effect re-runs against the settled record.
   */
  const [workdirDefaultHolds, setWorkdirDefaultHolds] = useState(0);
  const holdWorkdirDefault = useCallback(async <T>(task: () => Promise<T>): Promise<T> => {
    setWorkdirDefaultHolds((count) => count + 1);
    try {
      return await task();
    } finally {
      setWorkdirDefaultHolds((count) => count - 1);
    }
  }, []);

  /**
   * Binds a chat that was just created mid-submit, before its first turn opens.
   *
   * Neither of the two paths below can cover this window: `applyRunner` had
   * no chat id to write to when the picker was used on the empty state, and the
   * workdir effect cannot fire until React has observed the new record — by
   * which time generation has already started. Left alone, the first turn runs
   * against the server's `default` runner with no workdir, so a configured
   * `restrictToolsToWorkdir` has nothing to contain.
   *
   * The permission pair binds here for the same reason the runner does. A user
   * who set it on the empty state left an override with a null chat id, and the
   * server has no record of it, so without this the very first turn — the one
   * whose permissions are most likely to have been chosen deliberately — runs on
   * the chat defaults instead.
   *
   * Returns the agent selection that was actually bound, rather than leaving
   * the caller to re-read `selectedAgentId` afterwards: that value is a stale
   * closure captured before this awaited call, so it can still show the
   * override this function just reverted after a rejected persist.
   */
  const bindNewChat = useCallback(
    async (chatId: string) => {
      const pendingRunner = runnerOverride?.chatId === null ? runnerOverride.runner : null;
      const pendingPermissions =
        permissionsOverride?.chatId === null ? permissionsOverride.permissions : null;
      let effectiveRunner: ChatRunnerConfiguration = DEFAULT_RUNNER;
      if (pendingRunner && (await applyRunner(chatId, pendingRunner))) {
        effectiveRunner = pendingRunner;
      }

      // Awaited before the caller opens the turn stream, so the hub reads the
      // chosen pair rather than racing the write it was sent alongside.
      if (pendingPermissions) await applyPermissions(chatId, pendingPermissions);

      if (!workdirDefaultedChatIds.current.has(chatId)) {
        workdirDefaultedChatIds.current.add(chatId);
        if (!defaultWorkdir) {
          setWorkdirPickerOpen(true);
        } else {
          await updateChat(chatId, { workdir: defaultWorkdir })
            .then(() => addRecentWorkdir(defaultWorkdir))
            .catch(() => setWorkdirPickerOpen(true));
        }
      }

      return runnerAgentSelection(effectiveRunner);
    },
    [
      addRecentWorkdir,
      applyPermissions,
      applyRunner,
      defaultWorkdir,
      permissionsOverride,
      runnerAgentSelection,
      runnerOverride,
      updateChat,
    ]
  );

  useEffect(() => {
    // A selected chat has an id before its record arrives, and a missing
    // record is indistinguishable from a null workdir. Acting on that window
    // would write the default over whatever the server actually has — and,
    // because the id is then marked as defaulted, never retry.
    if (!currentChatId || !currentChat || currentChat.workdir) return;
    // A held default is deferred, not skipped: the hold count is state, so its
    // release re-runs this effect against the record the setup actually left —
    // crucially before the id is marked as defaulted.
    if (workdirDefaultHolds > 0) return;
    if (workdirDefaultedChatIds.current.has(currentChatId)) return;
    workdirDefaultedChatIds.current.add(currentChatId);

    // The default is one path with no machine attached: it is picked in Settings
    // against the hub, and `workspaceSettings` has no environment dimension. On
    // another machine it is at best a path that does not exist — a doomed round
    // trip to a runtime that may be a cold SSH dial — and at worst a *different*
    // directory that happens to share the name, which validates and silently
    // binds the chat to the wrong project.
    //
    // Ask instead. The picker browses through the chat, so it lists the
    // machine the chat is actually on. This is also where the failing write
    // already ended up, minus the trip.
    if (!defaultWorkdir || currentChat.environmentId !== LOCAL_ENVIRONMENT_ID) {
      setWorkdirPickerOpen(true);
      return;
    }

    void updateChat(currentChatId, { workdir: defaultWorkdir })
      .then(() => addRecentWorkdir(defaultWorkdir))
      .catch(() => setWorkdirPickerOpen(true));
  }, [
    addRecentWorkdir,
    currentChat,
    currentChatId,
    defaultWorkdir,
    updateChat,
    workdirDefaultHolds,
  ]);

  return {
    agents,
    isAgentListLoading: agentsQuery.isLoading,
    runner: activeRunner,
    runnerPermissions,
    selectedAgentId,
    selectedAgent,
    currentWorkdir: currentChat?.workdir ?? null,
    isWorkdirPickerOpen,
    bindNewChat,
    holdWorkdirDefault,
    whenRunnerPersisted,
    setRunnerAgentId,
    setRunnerTarget,
    setRunnerPermissions,
    openWorkdirPicker,
    closeWorkdirPicker,
    selectWorkdir,
  };
}
