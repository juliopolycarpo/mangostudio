import type { ChatDisplaySettings, DiffPreviewMode } from '@mangostudio/shared/app-settings';
import {
  type AppSettings,
  appSettingsPatchExcludingProfiles,
  type AppSettingsPutBody,
  type ChatTitleSettings,
  type ChatTitleStrategy,
  DEFAULT_APP_SETTINGS,
  DEFAULT_CHAT_TITLE_SETTINGS,
  DEFAULT_CONTEXT_SETTINGS,
  DEFAULT_PROMPT_SETTINGS,
  mergeAppSettingsPatch,
  type MultiAgentSettings,
  normalizeAppSettings,
  normalizeChatTitleSettings,
} from '@mangostudio/shared/app-settings';
import type { ContextCompactionBehavior, ContextSettings } from '@mangostudio/shared/chat';
import { DEFAULT_COMMIT_MESSAGE_PROMPT } from '@mangostudio/shared/git';
import type { RuleFileSetting } from '@mangostudio/shared/prompt-rules';
import {
  type WorkspacePanelId,
  type WorkspacePanelSettings,
  type WorkspaceSettings,
} from '@mangostudio/shared/workspaces';
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useToast } from '@/components/ui/Toast';
import { updateAppSettings } from '@/features/settings/app/api';
import {
  appSettingsConfirmedWrite,
  appSettingsConflictEpoch,
  appSettingsConflictRefreshPending,
  appSettingsKeys,
  appSettingsQueryOptions,
  appSettingsQueueCanSave,
  appSettingsRevision,
  beginAppSettingsWrite,
  inheritAppSettingsWrite,
  isAppSettingsConflict,
  keepAppSettingsMetadata,
  recordAppSettingsConflict,
  refreshAppSettingsAfterConflict,
} from '@/features/settings/app/queries';
import { rebaseAppSettingsDraft } from '@/features/settings/app/rebase-draft';
import { useI18n } from '@/hooks/use-i18n';
import { useSendOnLeave } from '@/lib/page-leave';
import { withRecentWorkdir } from '@/lib/recent-workdirs';
import { ApiError } from '@/lib/utils';

export { DEFAULT_CHAT_TITLE_SETTINGS, DEFAULT_CONTEXT_SETTINGS, DEFAULT_PROMPT_SETTINGS };

const SETTINGS_SAVE_DEBOUNCE_MS = 300;

function createCustomRule(): RuleFileSetting {
  return {
    id: `custom-${Date.now()}`,
    label: '',
    path: '',
    enabled: false,
    injectionRole: 'system',
    sendFrequency: 'first-turn',
  };
}

function withRuleFileUpdates(
  current: AppSettings['promptSettings'],
  id: string,
  updates: Partial<RuleFileSetting>
): AppSettings['promptSettings'] {
  if (id === 'agentsMd' || id === 'claudeMd') {
    return { ...current, [id]: { ...current[id], ...updates } };
  }
  return {
    ...current,
    customRules: current.customRules.map((rule) =>
      rule.id === id ? { ...rule, ...updates } : rule
    ),
  };
}

/** Lowest first: the normalizer sorts the thresholds into these fields. */
const CONTEXT_THRESHOLDS = ['warningThreshold', 'dangerThreshold', 'hardStopThreshold'] as const;

/**
 * Merges an edit and moves the other thresholds only as far as the edited one
 * needs. Left out of order, the normalizer's sort would hand the typed number to
 * a neighbouring field.
 */
function applyContextSettings(
  current: ContextSettings,
  updates: Partial<ContextSettings>
): ContextSettings {
  const next = { ...current, ...updates };
  CONTEXT_THRESHOLDS.forEach((edited, position) => {
    const value = updates[edited];
    if (value === undefined) return;
    for (const lower of CONTEXT_THRESHOLDS.slice(0, position)) {
      next[lower] = Math.min(next[lower], value);
    }
    for (const higher of CONTEXT_THRESHOLDS.slice(position + 1)) {
      next[higher] = Math.max(next[higher], value);
    }
  });
  return next;
}

/**
 * App settings auto-save. Every setter writes the cache immediately and lets a
 * trailing debounce carry the whole object to the server, so a burst of edits
 * costs one PUT.
 *
 * The PUT carries only the fields this surface owns, so a concurrent edit to a
 * setting it does not show — a library toggle, first-run progress — survives.
 * Each burst retains the revision of the snapshot it edited. A stale revision
 * is rejected rather than overwriting another writer; a conflict refreshes the
 * confirmed settings before another edit can be submitted.
 */
export function useGlobalSettings() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { t } = useI18n();
  const pendingSaveRef = useRef<{
    readonly settings: AppSettings;
    readonly revision: string | undefined;
    readonly conflictEpoch: number;
    readonly confirmedWrite: number | undefined;
  } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSaveRef = useRef<{
    promise: Promise<unknown>;
    revision: string | undefined;
    /** What this submission is writing: unconfirmed until its PUT answers. */
    settings: AppSettings;
  } | null>(null);
  /**
   * State to restore when a save fails, captured when an edit burst starts.
   * It cannot be read at mutate time: the setters write the cache immediately,
   * so by then the optimistic value is all that is left.
   */
  const rollbackRef = useRef<AppSettings | null>(null);
  /**
   * Monotonic submission counter. An edit made while a PUT is still open starts
   * a second one, and the two can settle out of order, so only the newest
   * submission is allowed to write the cache — an older response must never
   * reinstate a value the user has already moved past.
   */
  const saveSequenceRef = useRef(0);
  const { data, isLoading, error } = useQuery({
    ...appSettingsQueryOptions(),
    placeholderData: DEFAULT_APP_SETTINGS,
  });

  const mutation = useMutation({
    mutationKey: appSettingsKeys.save(),
    mutationFn: ({
      patch,
      revision,
    }: {
      patch: AppSettingsPutBody;
      revision: string | undefined;
      /** The text stays in its field when this fails, so the toast must not say it was reverted. */
      keepsText: boolean;
    }) => updateAppSettings(patch, revision),
    onMutate: () => {
      saveSequenceRef.current += 1;
      const write = beginAppSettingsWrite(queryClient);
      return {
        previousSettings: rollbackRef.current,
        sequence: saveSequenceRef.current,
        write,
      };
    },
    onError: async (error, { keepsText }, context) => {
      // A superseded save must not roll back: a newer submission either already
      // persisted its value or will report its own failure against it.
      // `rollbackRef` first: a refetch that landed while this save was open
      // rebased it onto the fetched snapshot (see the rebase effect), and
      // `previousSettings` still names the one the burst started on. Restoring
      // that would drop what the refetch brought and leave the cache on a
      // revision the next `If-Match` is guaranteed to lose.
      const restoredSettings = context?.write.isLatest()
        ? (rollbackRef.current ?? context.previousSettings)
        : null;
      if (restoredSettings) {
        queryClient.setQueryData(appSettingsKeys.current(), restoredSettings);
      }
      // A silent failure reads as a control that simply refused to move, so the
      // toast is unconditional — but only the branch that actually restored the
      // cache may claim the change was reverted. A superseded save leaves the
      // newer value on screen, and telling the user it was rolled back would
      // send them looking for an edit that is still there.
      toast(
        restoredSettings && !keepsText
          ? t.errors.settingsSaveReverted
          : t.errors.settingsSaveFailed,
        'error'
      );
      if (context?.write.isLatest()) {
        if (isAppSettingsConflict(error)) {
          // A queued burst was also built on the rejected snapshot. Let the
          // error remain visible and require a fresh edit after the refetch;
          // its old whole-field values must never replay over the winner.
          if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
          pendingSaveRef.current = null;
          rollbackRef.current = null;
        }
        await refreshAppSettingsAfterConflict(queryClient, error);
      } else if (isAppSettingsConflict(error)) {
        // Do not refetch over a newer submission. A queue derived from its
        // confirmed success is still fresh; older queues must be discarded.
        recordAppSettingsConflict(queryClient, context?.write.order);
      }
    },
    onSuccess: async (savedSettings, submitted, context) => {
      if (!context.write.isLatest()) return;
      // A read started before this confirmed response can still be in flight.
      // Cancel its cache publication before accepting the response, even when
      // another mounted settings surface started that read after a conflict.
      await queryClient.cancelQueries({ queryKey: appSettingsKeys.current() }, { revert: false });
      if (!context.write.isLatest()) return;
      const confirmed = keepAppSettingsMetadata(savedSettings, normalizeAppSettings(savedSettings));
      let nextCache = confirmed;
      const pending = pendingSaveRef.current;
      const revision = appSettingsRevision(savedSettings);
      if (
        pending?.revision !== undefined &&
        revision !== undefined &&
        submitted.revision !== undefined &&
        pending.revision !== submitted.revision &&
        pending.revision !== revision
      ) {
        // A refetch re-anchored the queue on a revision later than this save's
        // own commit: this save committed on the one it named, so anything
        // else is a write that landed after it. The cache already holds the
        // fetched state plus the queued edits, and the response in hand is
        // older than both, so publishing it would drop the queued edits from
        // the cache the next keystroke builds on.
        return;
      }
      if (
        pending &&
        revision !== undefined &&
        submitted.revision !== undefined &&
        (pending.revision === submitted.revision || pending.revision === revision)
      ) {
        // This owner's queued typing extends the exact snapshot its own PUT
        // just confirmed. Advance that queue only; another owner's older draft
        // cannot borrow this revision. Keep detection-derived profiles from the
        // confirmed response instead of a pending placeholder in the draft.
        const settings = normalizeAppSettings(
          mergeAppSettingsPatch(confirmed, appSettingsPatchExcludingProfiles(pending.settings))
        );
        pendingSaveRef.current = {
          ...pending,
          settings,
          revision,
          confirmedWrite: context.write.order,
        };
        rollbackRef.current = confirmed;
        nextCache = keepAppSettingsMetadata(savedSettings, settings);
      }
      await context.write.publish(nextCache);
    },
    onSettled: (_savedSettings, _error, _nextSettings, context) => {
      // A newer submission still in flight keeps the burst open just as a queued
      // save does. Clearing the baseline while one is outstanding would let the
      // next edit adopt an optimistic value the server has not confirmed as its
      // rollback target, so a later failure would restore something that was
      // never persisted.
      if (context?.sequence !== saveSequenceRef.current) return;
      // A save queued mid-flight keeps the burst — and its rollback target — open.
      if (pendingSaveRef.current === null) rollbackRef.current = null;
    },
  });

  const settings = useMemo(() => normalizeAppSettings(data ?? DEFAULT_APP_SETTINGS), [data]);

  /**
   * `useMutation` returns a fresh object on every render, so the debounce must
   * key off `mutate` — which is stable for the observer's lifetime — and never
   * off the result object: the unmount-flush effect below re-runs its cleanup
   * whenever its dependency changes, so an unstable one would flush the pending
   * save on every re-render and the debounce would never coalesce anything.
   */
  const { mutateAsync } = mutation;

  const submitPendingSave = useCallback(
    async (keepsText = false): Promise<void> => {
      // Revision-backed edits from this owner extend its prior write. Await that
      // write so its confirmed revision can authorize the queued typing. Legacy
      // servers without revisions keep the existing overlap behavior.
      while (activeSaveRef.current?.revision !== undefined) {
        try {
          await activeSaveRef.current.promise;
        } catch (error) {
          pendingSaveRef.current = null;
          rollbackRef.current = null;
          throw error;
        }
      }
      const pendingSettings = pendingSaveRef.current;
      if (!pendingSettings) return;
      pendingSaveRef.current = null;
      if (
        !appSettingsQueueCanSave(
          queryClient,
          pendingSettings.conflictEpoch,
          pendingSettings.confirmedWrite
        )
      ) {
        rollbackRef.current = null;
        throw new ApiError({ error: t.errors.settingsSaveFailed, code: 'CONFLICT' });
      }
      const promise = mutateAsync({
        patch: appSettingsPatchExcludingProfiles(pendingSettings.settings),
        revision: pendingSettings.revision,
        keepsText,
      });
      const active = {
        promise,
        revision: pendingSettings.revision,
        settings: pendingSettings.settings,
      };
      activeSaveRef.current = active;
      try {
        await promise;
      } finally {
        if (activeSaveRef.current === active) activeSaveRef.current = null;
      }
    },
    [mutateAsync, queryClient, t]
  );

  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    void submitPendingSave().catch(() => undefined);
  }, [submitPendingSave]);

  useSendOnLeave(flushPendingSave);

  /**
   * Keeps unsent edits across a refetch.
   *
   * Anything can refetch the app settings while the user is typing: the
   * realtime ack, the hub's detection event, another tab's write. The refetch
   * replaces the cache the setters build from, so without this the edits made
   * since the last answer vanish from the screen and from the next patch, which
   * is only sent once the debounce settles. Rebasing the burst's edited fields
   * over what arrived keeps them (see `rebaseAppSettingsDraft`) and re-anchors
   * the queued save on the fetched revision, so `If-Match` names the snapshot
   * the edit now sits on; if that is stale too, the save is rejected and the
   * conflict path refreshes as usual.
   *
   * Every mounted consumer registers its own listener over its own refs, and
   * they all run for the same event in subscription order. A consumer with no
   * burst returns at once. When two have one, the later reads the earlier's
   * rebased cache as its "fetched" state and re-applies only its own edited
   * fields on top, so the shared cache ends up as fetched plus both edits
   * (pinned by the "several consumers" tests). Capturing the fetched data once
   * per client instead would let the last writer overwrite the other's edits.
   *
   * Only reads rebase: a cache write from this hook is `manual`, and a queue
   * the conflict epoch already rejected is left to fail, since replaying it
   * is exactly what that guard forbids.
   */
  useEffect(() => {
    const currentHash = hashKey(appSettingsKeys.current());
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      if (event.action.manual === true || event.query.queryHash !== currentHash) return;

      const burstStart = rollbackRef.current;
      const pending = pendingSaveRef.current;
      const draft = pending?.settings ?? activeSaveRef.current?.settings;
      const fetched = event.query.state.data as AppSettings | undefined;
      if (!burstStart || !draft || !fetched) return;
      if (
        pending &&
        !appSettingsQueueCanSave(queryClient, pending.conflictEpoch, pending.confirmedWrite)
      ) {
        return;
      }

      const rebased = normalizeAppSettings(rebaseAppSettingsDraft(burstStart, draft, fetched));
      const cache = queryClient.setQueryData<AppSettings>(
        appSettingsKeys.current(),
        keepAppSettingsMetadata(fetched, rebased)
      );
      // The fetched value is the new rollback target: a failed save restores
      // what the server holds, not the settings from before the refetch.
      rollbackRef.current = keepAppSettingsMetadata(fetched, normalizeAppSettings(fetched));
      if (pending) {
        pendingSaveRef.current = {
          settings: rebased,
          revision: appSettingsRevision(fetched),
          conflictEpoch: pending.conflictEpoch,
          confirmedWrite: appSettingsConfirmedWrite(cache),
        };
      }
    });
  }, [queryClient]);

  const saveSettings = useCallback(
    (updater: (current: AppSettings) => AppSettings) => {
      if (appSettingsConflictRefreshPending(queryClient)) {
        // A conflict refresh is pending or failed. Do not build another whole
        // field from that rejected cache, including consent writes callers await.
        // Only a 409 counts: an ordinary invalidation leaves the cache usable,
        // and the refetch it starts is rebased under whatever is typed meanwhile.
        toast(t.errors.settingsSaveFailed, 'error');
        void queryClient
          .fetchQuery({ ...appSettingsQueryOptions(), staleTime: 0 })
          .catch(() => undefined);
        return false;
      }
      const conflictEpoch = appSettingsConflictEpoch(queryClient);
      const cachedSettings = queryClient.getQueryData<AppSettings>(appSettingsKeys.current());
      const confirmedWrite = appSettingsConfirmedWrite(cachedSettings);
      if (
        pendingSaveRef.current &&
        (!appSettingsQueueCanSave(
          queryClient,
          pendingSaveRef.current.conflictEpoch,
          pendingSaveRef.current.confirmedWrite
        ) ||
          pendingSaveRef.current.confirmedWrite !== confirmedWrite)
      ) {
        // A refreshed or newly confirmed cache starts a new rollback baseline.
        rollbackRef.current = null;
      }
      const currentSettings = normalizeAppSettings(cachedSettings ?? DEFAULT_APP_SETTINGS);

      // Both cache writes keep the "library defaults pending" flag the
      // normalizer drops: until this edit's PUT answers (after detection), the
      // library locations in the cache are still placeholders.
      rollbackRef.current ??= keepAppSettingsMetadata(cachedSettings, currentSettings);
      // Normalizing here is what keeps auto-save from ever sending an
      // out-of-range value: every clamp the schema declares is applied to the
      // local edit before it is queued.
      const nextSettings = normalizeAppSettings(updater(currentSettings));
      const optimisticCache = queryClient.setQueryData<AppSettings>(
        appSettingsKeys.current(),
        keepAppSettingsMetadata(cachedSettings, nextSettings)
      );
      inheritAppSettingsWrite(cachedSettings, optimisticCache);
      pendingSaveRef.current = {
        settings: nextSettings,
        revision: appSettingsRevision(cachedSettings),
        conflictEpoch,
        confirmedWrite,
      };
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
      }

      saveTimerRef.current = setTimeout(() => {
        flushPendingSave();
      }, SETTINGS_SAVE_DEBOUNCE_MS);
      return true;
    },
    [flushPendingSave, queryClient, t, toast]
  );

  /**
   * The same write, without the debounce and with a promise the caller can wait
   * on.
   *
   * Auto-save is fire-and-forget because every control it backs is a preference:
   * a failed write toasts, rolls back, and costs the user a re-click. A record
   * that gates something — consent before a third party runs a turn — cannot be
   * queued that way, because the thing it gates would start while the write is
   * still in the debounce window and could still fail.
   *
   * Everything `saveSettings` establishes still applies: the same normalization,
   * the same rollback baseline, the same writer id. Only the timer is skipped,
   * so an edit already queued rides along rather than being dropped.
   */
  const saveSettingsNow = useCallback(
    async (updater: (current: AppSettings) => AppSettings, keepsText = false) => {
      if (!saveSettings(updater)) {
        throw new ApiError({ error: t.errors.settingsSaveFailed, code: 'CONFLICT' });
      }
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      await submitPendingSave(keepsText);
    },
    [saveSettings, submitPendingSave, t]
  );

  const updatePromptSettings = useCallback(
    (updater: (current: AppSettings['promptSettings']) => AppSettings['promptSettings']) => {
      saveSettings((current) => ({
        ...current,
        promptSettings: updater(current.promptSettings),
      }));
    },
    [saveSettings]
  );

  const updateContextSettings = useCallback(
    (updates: Partial<ContextSettings>) => {
      saveSettings((current) => ({
        ...current,
        contextSettings: applyContextSettings(current.contextSettings, updates),
      }));
    },
    [saveSettings]
  );

  const updateChatTitleSettings = useCallback(
    (updates: Partial<ChatTitleSettings>) => {
      saveSettings((current) => ({
        ...current,
        chatTitleSettings: normalizeChatTitleSettings({
          ...current.chatTitleSettings,
          ...updates,
        }),
      }));
    },
    [saveSettings]
  );

  const updateMultiAgentSettings = useCallback(
    (updates: Partial<MultiAgentSettings>) => {
      saveSettings((current) => ({
        ...current,
        multiAgentSettings: {
          ...current.multiAgentSettings,
          ...updates,
        },
      }));
    },
    [saveSettings]
  );

  const updateWorkspaceSettings = useCallback(
    (updater: (current: WorkspaceSettings) => WorkspaceSettings) => {
      saveSettings((current) => ({
        ...current,
        workspaceSettings: updater(current.workspaceSettings),
      }));
    },
    [saveSettings]
  );

  const updateWorkspacePanelSettings = useCallback(
    (updater: (current: WorkspacePanelSettings) => WorkspacePanelSettings) => {
      updateWorkspaceSettings((current) => ({
        ...current,
        sidePanel: updater(current.sidePanel),
      }));
    },
    [updateWorkspaceSettings]
  );

  const setWorkspacePanelVisible = useCallback(
    (panelId: WorkspacePanelId, visible: boolean) => {
      updateWorkspacePanelSettings((current) => {
        const visiblePanelIds = current.visiblePanelIds.filter((id) => id !== panelId);
        if (visible) visiblePanelIds.push(panelId);
        return { ...current, visiblePanelIds };
      });
    },
    [updateWorkspacePanelSettings]
  );

  const moveWorkspacePanel = useCallback(
    (panelId: WorkspacePanelId, direction: 'up' | 'down') => {
      updateWorkspacePanelSettings((current) => {
        const panelOrder = [...current.panelOrder];
        const currentIndex = panelOrder.indexOf(panelId);
        const nextIndex = currentIndex + (direction === 'up' ? -1 : 1);
        if (currentIndex === -1 || nextIndex < 0 || nextIndex >= panelOrder.length) return current;
        [panelOrder[currentIndex], panelOrder[nextIndex]] = [
          panelOrder[nextIndex],
          panelOrder[currentIndex],
        ];
        return { ...current, panelOrder };
      });
    },
    [updateWorkspacePanelSettings]
  );

  const updateChatDisplaySettings = useCallback(
    (updates: Partial<ChatDisplaySettings>) => {
      saveSettings((current) => ({
        ...current,
        chatDisplaySettings: { ...current.chatDisplaySettings, ...updates },
      }));
    },
    [saveSettings]
  );

  const updateGitSettings = useCallback(
    (updates: Partial<AppSettings['gitSettings']>) => {
      saveSettings((current) => ({
        ...current,
        gitSettings: { ...current.gitSettings, ...updates },
      }));
    },
    [saveSettings]
  );

  const updateExternalApiSettings = useCallback(
    (updates: Partial<AppSettings['externalApiSettings']>) => {
      saveSettings((current) => ({
        ...current,
        externalApiSettings: { ...current.externalApiSettings, ...updates },
      }));
    },
    [saveSettings]
  );

  /**
   * Awaited rather than queued: this is where a disclosure acknowledgement is
   * recorded, and the caller must not point a chat at a vendor until the record
   * of being told about it has actually persisted.
   */
  const updateExternalAgentSettings = useCallback(
    (updates: Partial<AppSettings['externalAgentSettings']>) => {
      return saveSettingsNow((current) => ({
        ...current,
        externalAgentSettings: { ...current.externalAgentSettings, ...updates },
      }));
    },
    [saveSettingsNow]
  );

  const updateCommitMessageSettings = useCallback(
    (updates: Partial<AppSettings['gitSettings']['commitMessage']>) => {
      saveSettings((current) => ({
        ...current,
        gitSettings: {
          ...current.gitSettings,
          commitMessage: { ...current.gitSettings.commitMessage, ...updates },
        },
      }));
    },
    [saveSettings]
  );

  const setTextSystemPrompt = useCallback(
    (value: string) => {
      updatePromptSettings((current) => ({ ...current, textSystemPrompt: value }));
    },
    [updatePromptSettings]
  );

  const updateRuleFileSetting = useCallback(
    (id: string, updates: Partial<RuleFileSetting>) => {
      updatePromptSettings((current) => withRuleFileUpdates(current, id, updates));
    },
    [updatePromptSettings]
  );

  // The writes behind text fields. A field has waited for the pause itself and
  // needs to know whether its text was stored, so these send at once and reject.
  const savePromptText = useCallback(
    (updater: (current: AppSettings['promptSettings']) => AppSettings['promptSettings']) =>
      saveSettingsNow(
        (current) => ({ ...current, promptSettings: updater(current.promptSettings) }),
        true
      ),
    [saveSettingsNow]
  );

  const addCustomRule = useCallback(() => {
    updatePromptSettings((current) => ({
      ...current,
      customRules: [...current.customRules, createCustomRule()],
    }));
  }, [updatePromptSettings]);

  const removeCustomRule = useCallback(
    (id: string) => {
      updatePromptSettings((current) => ({
        ...current,
        customRules: current.customRules.filter((rule) => rule.id !== id),
      }));
    },
    [updatePromptSettings]
  );

  const resetSettings = useCallback(() => {
    // `profileSettings` is carried through rather than reset with the rest.
    // This screen no longer *sends* that subtree, so writing the defaults into
    // the cache would be a lie the rest of the app reads: the first-run gate
    // resolves onboarding out of this very entry, and a cache that says
    // "never started" bounces the person into the wizard until the PUT answers.
    saveSettings((current) => ({
      ...DEFAULT_APP_SETTINGS,
      profileSettings: current.profileSettings,
    }));
  }, [saveSettings]);

  return {
    isLoading,
    error,
    promptSettings: settings.promptSettings,
    setTextSystemPrompt,
    saveTextSystemPrompt: (value: string) =>
      savePromptText((current) => ({ ...current, textSystemPrompt: value })),
    saveImageSystemPrompt: (value: string) =>
      savePromptText((current) => ({ ...current, imageSystemPrompt: value })),
    saveRuleFilePath: (id: string, path: string) =>
      savePromptText((current) => withRuleFileUpdates(current, id, { path })),
    updateRuleFileSetting,
    addCustomRule,
    removeCustomRule,
    contextSettings: settings.contextSettings,
    multiAgentSettings: settings.multiAgentSettings,
    workspaceSettings: settings.workspaceSettings,
    gitSettings: settings.gitSettings,
    externalApiSettings: settings.externalApiSettings,
    externalAgentSettings: settings.externalAgentSettings,
    updateExternalAgentSettings,
    chatTitleSettings: settings.chatTitleSettings,
    chatDisplaySettings: settings.chatDisplaySettings,
    setDiffPreviewsEnabled: (value: boolean) =>
      updateChatDisplaySettings({ diffPreviewsEnabled: value }),
    setDiffPreviewMode: (value: DiffPreviewMode) =>
      updateChatDisplaySettings({ diffPreviewMode: value }),
    setContextCompactionBehavior: (value: ContextCompactionBehavior) =>
      updateContextSettings({ compactionBehavior: value }),
    setContextWarningThreshold: (value: number) =>
      updateContextSettings({ warningThreshold: value }),
    setContextDangerThreshold: (value: number) => updateContextSettings({ dangerThreshold: value }),
    setContextHardStopThreshold: (value: number) =>
      updateContextSettings({ hardStopThreshold: value }),
    setPreferredSummaryModel: (value: string) =>
      updateContextSettings({ preferredSummaryModel: value }),
    setMultiAgentEnabled: (value: boolean) => updateMultiAgentSettings({ enabled: value }),
    setTraceVisibility: (value: MultiAgentSettings['traceVisibility']) =>
      updateMultiAgentSettings({ traceVisibility: value }),
    setMaxDelegationDepth: (value: number) => updateMultiAgentSettings({ maxDepth: value }),
    setMaxSubagentCalls: (value: number) => updateMultiAgentSettings({ maxSubagentCalls: value }),
    setSubagentTimeoutMs: (value: number) => updateMultiAgentSettings({ timeoutMs: value }),
    setDefaultSubagentMaxTurns: (value: number) =>
      updateMultiAgentSettings({ defaultMaxTurns: value }),
    setDefaultWorkdir: (value: string) =>
      updateWorkspaceSettings((current) => ({ ...current, defaultWorkdir: value })),
    setRestrictToolsToWorkdir: (value: boolean) =>
      updateWorkspaceSettings((current) => ({ ...current, restrictToolsToWorkdir: value })),
    setWorkspacePanelVisible,
    moveWorkspacePanel,
    setWorkspacePanelWidth: (value: number) =>
      updateWorkspacePanelSettings((current) => ({ ...current, width: value })),
    setChatSidebarWidth: (value: number) =>
      updateWorkspaceSettings((current) => ({ ...current, chatSidebarWidth: value })),
    addRecentWorkdir: (value: string) =>
      updateWorkspaceSettings((current) => withRecentWorkdir(current, value)),
    setChatAutoRenameEnabled: (value: boolean) =>
      updateChatTitleSettings({ autoRenameEnabled: value }),
    setChatTitleStrategy: (value: ChatTitleStrategy) =>
      updateChatTitleSettings({ strategy: value }),
    setChatTitlePromptPrefixLength: (value: number) =>
      updateChatTitleSettings({ promptPrefixLength: value }),
    setPreferredChatTitleModel: (value: string) =>
      updateChatTitleSettings({ preferredModel: value }),
    setSignCommits: (value: boolean) => updateGitSettings({ signCommits: value }),
    setSignOff: (value: boolean) => updateGitSettings({ signOff: value }),
    setPreferredCommitMessageModel: (value: string) =>
      updateCommitMessageSettings({ preferredModel: value }),
    saveCommitMessageSystemPrompt: (value: string) =>
      saveSettingsNow(
        (current) => ({
          ...current,
          gitSettings: {
            ...current.gitSettings,
            commitMessage: { ...current.gitSettings.commitMessage, systemPrompt: value },
          },
        }),
        true
      ),
    resetCommitMessageSystemPrompt: () =>
      updateCommitMessageSettings({ systemPrompt: DEFAULT_COMMIT_MESSAGE_PROMPT }),
    setCommitMessageMaxDiffKb: (value: number) => updateCommitMessageSettings({ maxDiffKb: value }),
    setExternalApiEnabled: (value: boolean) => updateExternalApiSettings({ enabled: value }),
    resetSettings,
  };
}
