import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { AppSettings, AppSettingsPutBody } from '@mangostudio/shared/app-settings';
import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { en } from '@mangostudio/shared/i18n';
import type { WorkspacePanelSettings } from '@mangostudio/shared/workspaces';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { getTabWriterId } from '@/lib/realtime/writer-id';

import { act, flushAsyncRender, renderHook, screen, waitFor } from '../../support/harness/render';
import {
  advanceTimersByTimeAsync,
  restoreRealTimers,
  useFakeTimers,
} from '../../support/harness/timers';

// No Bun equivalent for `vi.mocked` — the `jest.fn()` handles created here are
// what the factory below hands back, so keep them instead.
const EXPANDED_DIFFS = {
  ...DEFAULT_APP_SETTINGS.chatDisplaySettings,
  diffPreviewMode: 'expanded',
} as const;
const COLLAPSED_DIFFS = {
  ...DEFAULT_APP_SETTINGS.chatDisplaySettings,
  diffPreviewMode: 'collapsed',
} as const;

const mockGet = jest.fn();
const mockPut = jest.fn();

/** Every save names this tab as the writer next to its precondition. */
function putOptions(revision: string) {
  return {
    headers: { 'x-mangostudio-writer-id': getTabWriterId(), 'if-match': revision },
    fetch: { keepalive: true },
  };
}

void mock.module('../../../src/lib/api-client', () => ({
  client: {
    api: {
      settings: {
        app: {
          get: mockGet,
          put: mockPut,
        },
      },
    },
  },
}));

// Static imports are evaluated before any statement above runs, so the hook
// has to come in afterwards or it binds the real api-client.
const { useGlobalSettings } = await import('../../../src/hooks/use-global-settings');
const { ApiError } = await import('../../../src/lib/utils');
const {
  appSettingsKeys,
  appSettingsQueryOptions,
  libraryLocationDefaultsPending,
  refreshAppSettingsAfterConflict,
} = await import('../../../src/features/settings/app/queries');

type MockGetResult = Awaited<ReturnType<typeof mockGet>>;
type MockPutResult = Awaited<ReturnType<typeof mockPut>>;

function mockQueryResult(data: unknown, error: unknown = null) {
  return { data, error } as unknown as MockGetResult;
}

function mockMutationResult(data: unknown, error: unknown = null) {
  return { data, error } as unknown as MockPutResult;
}

describe('useGlobalSettings', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPut.mockReset();
    mockGet.mockResolvedValue(mockQueryResult(DEFAULT_APP_SETTINGS));
    mockPut.mockImplementation((settings: AppSettingsPutBody) =>
      Promise.resolve(mockMutationResult(settings as AppSettings))
    );
  });

  it('returns defaults while loading and then hydrates from the API', async () => {
    const persistedSettings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      chatDisplaySettings: EXPANDED_DIFFS,
      promptSettings: {
        ...DEFAULT_APP_SETTINGS.promptSettings,
        textSystemPrompt: 'Persisted prompt',
      },
    };
    mockGet.mockResolvedValue(mockQueryResult(persistedSettings));

    const { result } = renderHook(() => useGlobalSettings());

    expect(result.current.chatDisplaySettings).toEqual(DEFAULT_APP_SETTINGS.chatDisplaySettings);
    await waitFor(() => expect(result.current.chatDisplaySettings).toEqual(EXPANDED_DIFFS));
    await waitFor(() =>
      expect(result.current.promptSettings.textSystemPrompt).toBe('Persisted prompt')
    );
  });

  it('keeps a queued draft revision when another owner confirms a newer cache snapshot', async () => {
    mockGet.mockResolvedValue(mockQueryResult({ ...DEFAULT_APP_SETTINGS, revision: '"r1"' }));
    const { result } = renderHook(() => ({
      settings: useGlobalSettings(),
      queryClient: useQueryClient(),
    }));
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));
    useFakeTimers();
    try {
      act(() => result.current.settings.setTextSystemPrompt('older draft'));
      // Another owner has committed a new snapshot while this draft is still
      // in the debounce. That response cannot authorize the older whole field.
      act(() => {
        result.current.queryClient.setQueryData(appSettingsKeys.current(), {
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          promptSettings: {
            ...DEFAULT_APP_SETTINGS.promptSettings,
            textSystemPrompt: 'newer confirmed',
          },
        });
      });
      await advanceTimersByTimeAsync(300);
      expect(mockPut).toHaveBeenCalledTimes(1);
      expect(mockPut.mock.calls[0]?.[0].promptSettings.textSystemPrompt).toBe('older draft');
      expect(mockPut.mock.calls[0]?.[1]).toEqual(putOptions('"r1"'));
    } finally {
      await restoreRealTimers();
    }
  });

  it('uses the confirmed response revision for a later edit', async () => {
    mockGet.mockResolvedValue(mockQueryResult({ ...DEFAULT_APP_SETTINGS, revision: '"r1"' }));
    mockPut.mockResolvedValue(mockMutationResult({ ...DEFAULT_APP_SETTINGS, revision: '"r2"' }));
    const { result } = renderHook(() => useGlobalSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    await act(async () => {
      await result.current.updateExternalAgentSettings({});
    });
    await act(async () => {
      await result.current.updateExternalAgentSettings({});
    });
    expect(mockPut.mock.calls[0]?.[1]).toEqual(putOptions('"r1"'));
    expect(mockPut.mock.calls[1]?.[1]).toEqual(putOptions('"r2"'));
  });

  it('persists chat title auto rename settings through the app settings mutation', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setChatAutoRenameEnabled(false);
    });

    await waitFor(() => expect(result.current.chatTitleSettings.autoRenameEnabled).toBe(false));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      chatTitleSettings: { autoRenameEnabled: false, promptPrefixLength: 30 },
    });
  });

  it('persists Git commit preferences through the app settings mutation', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setSignCommits(true);
      result.current.setSignOff(true);
    });

    await waitFor(() =>
      expect(result.current.gitSettings).toEqual({
        ...DEFAULT_APP_SETTINGS.gitSettings,
        signCommits: true,
        signOff: true,
      })
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      gitSettings: { signCommits: true, signOff: true },
    });
  });

  it('persists commit-message generation preferences', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setPreferredCommitMessageModel('fast-model');
      result.current.setCommitMessageMaxDiffKb(200);
      // Last: a text write sends at once, and takes the queued edits with it.
      void result.current.saveCommitMessageSystemPrompt('Write a focused message.');
    });

    await waitFor(() =>
      expect(result.current.gitSettings.commitMessage).toEqual({
        preferredModel: 'fast-model',
        systemPrompt: 'Write a focused message.',
        maxDiffKb: 200,
      })
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      gitSettings: {
        commitMessage: {
          preferredModel: 'fast-model',
          systemPrompt: 'Write a focused message.',
          maxDiffKb: 200,
        },
      },
    });
  });

  it('persists model-based chat title settings through the app settings mutation', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setChatTitleStrategy('model');
    });

    await waitFor(() => expect(result.current.chatTitleSettings.strategy).toBe('model'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      chatTitleSettings: { strategy: 'model', preferredModel: 'current_model' },
    });

    mockPut.mockClear();

    act(() => {
      result.current.setPreferredChatTitleModel('title-model');
    });

    await waitFor(() =>
      expect(result.current.chatTitleSettings.preferredModel).toBe('title-model')
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      chatTitleSettings: { strategy: 'model', preferredModel: 'title-model' },
    });
  });

  it('clamps chat title prompt prefix length before persisting', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setChatTitlePromptPrefixLength(120);
    });

    await waitFor(() => expect(result.current.chatTitleSettings.promptPrefixLength).toBe(80));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      chatTitleSettings: { autoRenameEnabled: true, promptPrefixLength: 80 },
    });
  });

  it('normalizes persisted context thresholds from the API', async () => {
    mockGet.mockResolvedValue(
      mockQueryResult({
        ...DEFAULT_APP_SETTINGS,
        contextSettings: {
          ...DEFAULT_APP_SETTINGS.contextSettings,
          compactionBehavior: 'auto_compact_current_chat',
          warningThreshold: 0.97,
          dangerThreshold: 0.85,
          hardStopThreshold: 0.92,
          preferredSummaryModel: 'gpt-4o-mini',
          // Stored by an older release; nothing reads it any more.
          providerCompactionEnabled: false,
        },
      })
    );

    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() =>
      expect(result.current.contextSettings).toEqual({
        compactionBehavior: 'auto_compact_current_chat',
        warningThreshold: 0.85,
        dangerThreshold: 0.92,
        hardStopThreshold: 0.97,
        preferredSummaryModel: 'gpt-4o-mini',
      })
    );
  });

  it.each([
    ['Critical below both', [85, 92, 97], 'setContextHardStopThreshold', 80, [80, 80, 80]],
    ['Critical at the minimum', [85, 92, 97], 'setContextHardStopThreshold', 50, [50, 50, 50]],
    ['Warning above both', [60, 60, 60], 'setContextWarningThreshold', 70, [70, 70, 70]],
    ['Danger below Warning', [60, 70, 80], 'setContextDangerThreshold', 55, [55, 55, 80]],
    ['an edit already in order', [60, 70, 80], 'setContextDangerThreshold', 75, [60, 75, 80]],
  ] as const)(
    'keeps the edited context threshold and pushes the others: %s',
    async (_case, [warning, danger, critical], setter, typed, expected) => {
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          contextSettings: {
            ...DEFAULT_APP_SETTINGS.contextSettings,
            warningThreshold: warning / 100,
            dangerThreshold: danger / 100,
            hardStopThreshold: critical / 100,
          },
        })
      );
      const { result } = renderHook(() => useGlobalSettings());
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      act(() => result.current[setter](typed / 100));

      await waitFor(() => {
        const { warningThreshold, dangerThreshold, hardStopThreshold } =
          result.current.contextSettings;
        expect([warningThreshold, dangerThreshold, hardStopThreshold]).toEqual(
          expected.map((percent) => percent / 100)
        );
      });
    }
  );

  it('persists prompt updates through the app settings mutation', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setTextSystemPrompt('new text prompt');
    });

    await waitFor(() =>
      expect(result.current.promptSettings.textSystemPrompt).toBe('new text prompt')
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      promptSettings: { textSystemPrompt: 'new text prompt' },
    });
  });

  it('persists a default workdir and keeps deduplicated recent workdirs', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setDefaultWorkdir('/srv/projects/mango');
      result.current.addRecentWorkdir('/srv/projects/other');
      result.current.addRecentWorkdir('/srv/projects/mango');
      result.current.addRecentWorkdir('/srv/projects/other');
    });

    await waitFor(() =>
      expect(result.current.workspaceSettings).toEqual({
        defaultWorkdir: '/srv/projects/mango',
        recentWorkdirs: ['/srv/projects/other', '/srv/projects/mango'],
        restrictToolsToWorkdir: false,
        chatSidebarWidth: DEFAULT_APP_SETTINGS.workspaceSettings.chatSidebarWidth,
        sidePanel: DEFAULT_APP_SETTINGS.workspaceSettings.sidePanel,
      })
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0].workspaceSettings).toEqual({
      defaultWorkdir: '/srv/projects/mango',
      recentWorkdirs: ['/srv/projects/other', '/srv/projects/mango'],
      restrictToolsToWorkdir: false,
      chatSidebarWidth: DEFAULT_APP_SETTINGS.workspaceSettings.chatSidebarWidth,
      sidePanel: DEFAULT_APP_SETTINGS.workspaceSettings.sidePanel,
    });
  });

  it('persists side panel visibility, order, and clamped width', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setWorkspacePanelVisible('git', false);
      result.current.moveWorkspacePanel('todos', 'up');
      result.current.setWorkspacePanelWidth(10_000);
      result.current.setChatSidebarWidth(10_000);
    });

    // Hiding `git` leaves the others visible, and moving `todos` up swaps it
    // past `github`. Both lists start from the full default panel set, so they
    // grow whenever a panel ships.
    const expectedSidePanel: WorkspacePanelSettings = {
      visiblePanelIds: ['github', 'todos', 'terminal'],
      panelOrder: ['git', 'todos', 'github', 'terminal'],
      width: 640,
    };

    await waitFor(() =>
      expect(result.current.workspaceSettings).toEqual({
        ...DEFAULT_APP_SETTINGS.workspaceSettings,
        chatSidebarWidth: 420,
        sidePanel: expectedSidePanel,
      })
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0].workspaceSettings).toEqual({
      ...DEFAULT_APP_SETTINGS.workspaceSettings,
      chatSidebarWidth: 420,
      sidePanel: expectedSidePanel,
    });
  });

  it('batches rapid prompt updates into a single persisted request', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setTextSystemPrompt('draft');
      result.current.setTextSystemPrompt('draft v2');
      result.current.setTextSystemPrompt('final prompt');
    });

    await waitFor(() =>
      expect(result.current.promptSettings.textSystemPrompt).toBe('final prompt')
    );
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      promptSettings: { textSystemPrompt: 'final prompt' },
    });
  });

  it('coalesces a typing burst into a single PUT', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // Fake timers only from here: the initial load above needs real ones, and
    // the gap between keystrokes has to be shorter than the 300ms debounce by
    // construction rather than by luck. With real timers this slept 40ms four
    // times, and a stall past 300ms anywhere in the burst fires an early PUT —
    // measured once in seven full-lane runs, where the assertion then read
    // "dr" instead of "draft".
    useFakeTimers();

    // Separate acts, so each keystroke commits its own render. The debounce has
    // to survive those re-renders: a timer keyed on the unstable `useMutation`
    // result would be flushed by the effect cleanup on every one of them.
    for (const value of ['d', 'dr', 'dra', 'draft']) {
      act(() => {
        result.current.setTextSystemPrompt(value);
      });
      await advanceTimersByTimeAsync(40);
    }

    expect(mockPut).not.toHaveBeenCalled();

    await advanceTimersByTimeAsync(300);
    await restoreRealTimers();

    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      promptSettings: { textSystemPrompt: 'draft' },
    });
  });

  it('flushes a still-pending save when the hook unmounts', async () => {
    const { result, unmount } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setTextSystemPrompt('draft left behind');
    });

    expect(mockPut).not.toHaveBeenCalled();

    unmount();

    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      promptSettings: { textSystemPrompt: 'draft left behind' },
    });
  });

  it('rolls the burst back to its starting point and reports a failed save', async () => {
    // Held open so the optimistic state is observable before the failure lands.
    let failPut: (() => void) | undefined;
    mockPut.mockImplementation(
      () =>
        new Promise((resolve) => {
          failPut = () =>
            resolve(mockMutationResult(null, { value: { error: 'settings write failed' } }));
        })
    );

    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setTextSystemPrompt('draft');
      result.current.setTextSystemPrompt('final draft');
    });

    // Optimistic: the burst is on screen well before the request settles.
    await waitFor(() => expect(result.current.promptSettings.textSystemPrompt).toBe('final draft'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    act(() => failPut?.());

    // Back to where the burst started, not to its first intermediate value.
    await waitFor(() =>
      expect(result.current.promptSettings.textSystemPrompt).toBe(
        DEFAULT_APP_SETTINGS.promptSettings.textSystemPrompt
      )
    );
    expect(screen.getByText(en.errors.settingsSaveReverted)).toBeTruthy();
  });

  /**
   * Two PUTs overlap when an edit lands while an earlier one is still open. The
   * pair can settle in either order, and only the newest submission may touch
   * the cache — an older response must never reinstate a value the user has
   * already typed past, nor drag the rollback target forward with it.
   */
  describe('overlapping saves', () => {
    /** Holds every PUT open so their settle order can be chosen by the test. */
    function holdEveryPut(): Array<(result: MockPutResult) => void> {
      const settlePut: Array<(result: MockPutResult) => void> = [];
      mockPut.mockImplementation(
        () =>
          new Promise((resolve) => {
            settlePut.push(resolve);
          })
      );
      return settlePut;
    }

    function failedPut(): MockPutResult {
      return mockMutationResult(null, { value: { error: 'settings write failed' } });
    }

    function savedPut(textSystemPrompt: string): MockPutResult {
      return mockMutationResult({
        ...DEFAULT_APP_SETTINGS,
        promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt },
      });
    }

    /**
     * Settles a held PUT and lets its mutation callbacks run before returning,
     * so what the next edit sees is the state they left behind.
     */
    async function settle(
      resolvePut: ((result: MockPutResult) => void) | undefined,
      putResult: MockPutResult
    ): Promise<void> {
      await act(async () => {
        resolvePut?.(putResult);
        await Promise.resolve();
      });
    }

    for (const succeeds of [true, false]) {
      it(`awaited consent waits for its prior revision-backed save (${succeeds ? 'success' : 'failure'})`, async () => {
        mockGet.mockResolvedValue(mockQueryResult({ ...DEFAULT_APP_SETTINGS, revision: '"r1"' }));
        const settlePut = holdEveryPut();
        const { result } = renderHook(() => useGlobalSettings());
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        useFakeTimers();
        try {
          act(() => result.current.setTextSystemPrompt('first'));
          await advanceTimersByTimeAsync(300);
          let completed = false;
          let failure: unknown;
          let consent: Promise<void> | undefined;
          act(() => {
            consent = result.current.updateExternalAgentSettings({}).then(
              () => {
                completed = true;
              },
              (error: unknown) => {
                failure = error;
              }
            );
          });
          await advanceTimersByTimeAsync(0);
          expect(mockPut).toHaveBeenCalledTimes(1);
          expect(completed).toBe(false);
          await settle(
            settlePut[0],
            succeeds
              ? mockMutationResult({ ...DEFAULT_APP_SETTINGS, revision: '"r2"' })
              : failedPut()
          );
          await advanceTimersByTimeAsync(0);
          if (succeeds) {
            expect(mockPut).toHaveBeenCalledTimes(2);
            expect(mockPut.mock.calls[1]?.[1]).toEqual(putOptions('"r2"'));
            expect(completed).toBe(false);
            await settle(
              settlePut[1],
              mockMutationResult({ ...DEFAULT_APP_SETTINGS, revision: '"r3"' })
            );
          }
          await act(async () => {
            await consent;
          });
          expect(completed).toBe(succeeds);
          if (!succeeds) {
            expect(mockPut).toHaveBeenCalledTimes(1);
            expect(failure).toBeInstanceOf(ApiError);
          }
        } finally {
          await restoreRealTimers();
        }
      });
    }

    it('waits for its prior revision-backed PUT when the next debounce expires', async () => {
      mockGet.mockResolvedValue(mockQueryResult({ ...DEFAULT_APP_SETTINGS, revision: '"r1"' }));
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => useGlobalSettings());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.setTextSystemPrompt('second'));
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(1);
        await settle(
          settlePut[0],
          mockMutationResult({
            ...DEFAULT_APP_SETTINGS,
            revision: '"r2"',
            promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: 'first' },
          })
        );
        await advanceTimersByTimeAsync(0);
        expect(mockPut).toHaveBeenCalledTimes(2);
        expect(mockPut.mock.calls[1]?.[0].promptSettings.textSystemPrompt).toBe('second');
        expect(mockPut.mock.calls[1]?.[1]).toEqual(putOptions('"r2"'));
        await settle(
          settlePut[1],
          mockMutationResult({ ...DEFAULT_APP_SETTINGS, revision: '"r3"' })
        );
      } finally {
        await restoreRealTimers();
      }
    });

    it('advances its own queued typing to the confirmed revision and rollback baseline', async () => {
      mockGet.mockResolvedValue(mockQueryResult({ ...DEFAULT_APP_SETTINGS, revision: '"r1"' }));
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => useGlobalSettings());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(1);
        act(() => result.current.setTextSystemPrompt('second'));
        await settle(
          settlePut[0],
          mockMutationResult({
            ...DEFAULT_APP_SETTINGS,
            revision: '"r2"',
            promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: 'first' },
          })
        );
        await advanceTimersByTimeAsync(0);
        expect(result.current.promptSettings.textSystemPrompt).toBe('second');
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(2);
        expect(mockPut.mock.calls[1]?.[1]).toEqual(putOptions('"r2"'));
        await settle(settlePut[1], failedPut());
        await advanceTimersByTimeAsync(0);
        expect(result.current.promptSettings.textSystemPrompt).toBe('first');
      } finally {
        await restoreRealTimers();
      }
    });

    it('does not claim a rollback when a superseded save fails', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => useGlobalSettings());

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      act(() => result.current.setTextSystemPrompt('first'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      act(() => result.current.setTextSystemPrompt('second'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));

      // The older PUT fails after a newer one has already been submitted.
      act(() => settlePut[0]?.(failedPut()));

      await waitFor(() => expect(screen.getByText(en.errors.settingsSaveFailed)).toBeTruthy());
      // Nothing was reverted — the newer value is still on screen — so telling
      // the user it was would send them looking for an edit that is still there.
      expect(result.current.promptSettings.textSystemPrompt).toBe('second');
      expect(screen.queryByText(en.errors.settingsSaveReverted)).toBeNull();
    });

    it('does not refetch over a newer edit when a superseded save conflicts', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => useGlobalSettings());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      act(() => result.current.setTextSystemPrompt('first'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      act(() => result.current.setTextSystemPrompt('second'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
      const reads = mockGet.mock.calls.length;
      await settle(
        settlePut[0],
        mockMutationResult(null, {
          value: { error: 'Settings changed', code: 'CONFLICT' },
        })
      );
      expect(result.current.promptSettings.textSystemPrompt).toBe('second');
      expect(mockGet.mock.calls).toHaveLength(reads);
      await settle(settlePut[1], savedPut('second'));
    });

    it('does not refetch over a newer submission owned by another hook', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => ({
        layout: useGlobalSettings(),
        outlet: useGlobalSettings(),
      }));
      await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
      const refresh = Promise.withResolvers<MockGetResult>();
      const stale = mockQueryResult({
        ...DEFAULT_APP_SETTINGS,
        promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: 'old winner' },
      });
      mockGet.mockImplementation(() => refresh.promise);
      const reads = mockGet.mock.calls.length;
      useFakeTimers();
      try {
        act(() => result.current.layout.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.outlet.setTextSystemPrompt('second'));
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(2);
        await settle(
          settlePut[0],
          mockMutationResult(null, { value: { error: 'Settings changed', code: 'CONFLICT' } })
        );
        await settle(settlePut[1], savedPut('second'));
        await advanceTimersByTimeAsync(0);
        expect(result.current.outlet.promptSettings.textSystemPrompt).toBe('second');
        await act(async () => {
          refresh.resolve(stale);
          await refresh.promise;
        });
        await advanceTimersByTimeAsync(0);
        expect(result.current.layout.promptSettings.textSystemPrompt).toBe('second');
        expect(mockGet.mock.calls).toHaveLength(reads);
      } finally {
        refresh.resolve(stale);
        for (const complete of settlePut) complete(savedPut('second'));
        await restoreRealTimers();
      }
    });

    it('keeps a confirmed save when an older conflict refresh finishes afterward', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => ({
        settings: useGlobalSettings(),
        queryClient: useQueryClient(),
      }));
      await waitFor(() => expect(result.current.settings.isLoading).toBe(false));
      const refresh = Promise.withResolvers<MockGetResult>();
      const stale = mockQueryResult({
        ...DEFAULT_APP_SETTINGS,
        promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: 'old winner' },
      });
      mockGet.mockImplementation(() => refresh.promise);
      useFakeTimers();
      let read: Promise<unknown> | undefined;
      try {
        act(() => result.current.settings.setTextSystemPrompt('confirmed'));
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(1);
        read = refreshAppSettingsAfterConflict(
          result.current.queryClient,
          new ApiError({ code: 'CONFLICT' })
        );
        await advanceTimersByTimeAsync(0);
        expect(mockGet).toHaveBeenCalledTimes(2);
        await settle(settlePut[0], savedPut('confirmed'));
        await advanceTimersByTimeAsync(0);
        expect(result.current.settings.promptSettings.textSystemPrompt).toBe('confirmed');
        await act(async () => {
          refresh.resolve(stale);
          await read;
        });
        await advanceTimersByTimeAsync(0);
        expect(result.current.settings.promptSettings.textSystemPrompt).toBe('confirmed');
        expect(
          result.current.queryClient.getQueryState(appSettingsKeys.current())?.isInvalidated
        ).toBe(false);
      } finally {
        refresh.resolve(stale);
        await read;
        for (const complete of settlePut) complete(savedPut('confirmed'));
        await restoreRealTimers();
      }
    });

    for (const owner of ['layout', 'outlet'] as const) {
      it(`persists ${owner}'s edit based on a confirmed newer save after a delayed conflict`, async () => {
        const settlePut = holdEveryPut();
        const { result } = renderHook(() => ({
          layout: useGlobalSettings(),
          outlet: useGlobalSettings(),
        }));
        await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
        const reads = mockGet.mock.calls.length;
        useFakeTimers();
        try {
          act(() => result.current.layout.setTextSystemPrompt('first'));
          await advanceTimersByTimeAsync(300);
          act(() => result.current.layout.setTextSystemPrompt('second'));
          await advanceTimersByTimeAsync(300);
          expect(mockPut).toHaveBeenCalledTimes(2);
          if (owner === 'outlet') {
            act(() => result.current.outlet.setTextSystemPrompt('queue before confirmation'));
          }
          await settle(settlePut[1], savedPut('second'));
          await advanceTimersByTimeAsync(0);
          act(() => result.current[owner].setTextSystemPrompt('third'));
          await advanceTimersByTimeAsync(0);
          expect(result.current[owner].promptSettings.textSystemPrompt).toBe('third');
          await settle(
            settlePut[0],
            mockMutationResult(null, { value: { error: 'Settings changed', code: 'CONFLICT' } })
          );
          await advanceTimersByTimeAsync(300);
          // This intent was built from confirmed PUT2, not PUT1's rejected base.
          // Keeping it on screen requires actually submitting it to the server.
          expect(mockPut).toHaveBeenCalledTimes(3);
          expect(mockPut.mock.calls[2]?.[0]).toMatchObject({
            promptSettings: { textSystemPrompt: 'third' },
          });
          expect(mockGet.mock.calls).toHaveLength(reads);
          await settle(settlePut[2], failedPut());
          await advanceTimersByTimeAsync(0);
          expect(result.current[owner].promptSettings.textSystemPrompt).toBe('second');
          // A subsequent field edit cannot inherit a discarded optimistic value.
          act(() => result.current[owner].setDiffPreviewMode('expanded'));
          await advanceTimersByTimeAsync(300);
          expect(mockPut.mock.calls[3]?.[0]).toMatchObject({
            chatDisplaySettings: EXPANDED_DIFFS,
            promptSettings: { textSystemPrompt: 'second' },
          });
        } finally {
          for (const complete of settlePut) complete(savedPut('second'));
          await restoreRealTimers();
        }
      });
    }

    it('preserves a queue based on another hook confirmed success after the replacement save', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => ({
        layout: useGlobalSettings(),
        outlet: useGlobalSettings(),
      }));
      await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.layout.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.layout.setTextSystemPrompt('second'));
        await advanceTimersByTimeAsync(300);
        await settle(settlePut[1], savedPut('second'));
        act(() => result.current.outlet.setTextSystemPrompt('third confirmed'));
        await advanceTimersByTimeAsync(300);
        await settle(settlePut[2], savedPut('third confirmed'));
        act(() => result.current.outlet.setTextSystemPrompt('fourth queued'));
        await settle(
          settlePut[0],
          mockMutationResult(null, { value: { error: 'Settings changed', code: 'CONFLICT' } })
        );
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(4);
        expect(mockPut.mock.calls[3]?.[0]).toMatchObject({
          promptSettings: { textSystemPrompt: 'fourth queued' },
        });
        await settle(settlePut[3], failedPut());
        await advanceTimersByTimeAsync(0);
        expect(result.current.outlet.promptSettings.textSystemPrompt).toBe('third confirmed');
      } finally {
        for (const complete of settlePut) complete(savedPut('third confirmed'));
        await restoreRealTimers();
      }
    });

    it('still discards another hook queue built before the newer confirmed save', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => ({
        layout: useGlobalSettings(),
        outlet: useGlobalSettings(),
      }));
      await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.layout.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.layout.setTextSystemPrompt('second'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.outlet.setTextSystemPrompt('older queued intent'));
        await settle(settlePut[1], savedPut('second'));
        await settle(
          settlePut[0],
          mockMutationResult(null, { value: { error: 'Settings changed', code: 'CONFLICT' } })
        );
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(2);
        expect(result.current.outlet.promptSettings.textSystemPrompt).toBe('second');
      } finally {
        for (const complete of settlePut) complete(savedPut('second'));
        await restoreRealTimers();
      }
    });

    it('does not revive an older queue across a refresh when a delayed conflict is superseded', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => ({
        layout: useGlobalSettings(),
        outlet: useGlobalSettings(),
        other: useGlobalSettings(),
      }));
      await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.layout.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.layout.setTextSystemPrompt('second'));
        await advanceTimersByTimeAsync(300);
        await settle(settlePut[1], savedPut('second'));
        act(() => result.current.other.setTextSystemPrompt('conflicting other save'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.outlet.setTextSystemPrompt('queued on second'));
        mockGet.mockResolvedValue(
          mockQueryResult({
            ...DEFAULT_APP_SETTINGS,
            promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: 'winner' },
          })
        );
        const conflict = mockMutationResult(null, {
          value: { error: 'Settings changed', code: 'CONFLICT' },
        });
        await settle(settlePut[2], conflict);
        await settle(settlePut[0], conflict);
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(3);
        expect(result.current.outlet.promptSettings.textSystemPrompt).toBe('winner');
      } finally {
        for (const complete of settlePut) complete(savedPut('winner'));
        await restoreRealTimers();
      }
    });

    it('discards a queued stale burst instead of replaying it after a conflict', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => useGlobalSettings());
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.setTextSystemPrompt('first'));
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(1);
        act(() => result.current.setTextSystemPrompt('queued stale burst'));
        mockGet.mockResolvedValue(
          mockQueryResult({
            ...DEFAULT_APP_SETTINGS,
            promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: 'winner' },
          })
        );
        await settle(
          settlePut[0],
          mockMutationResult(null, {
            value: { error: 'Settings changed', code: 'CONFLICT' },
          })
        );
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(1);
        expect(result.current.promptSettings.textSystemPrompt).toBe('winner');
      } finally {
        await restoreRealTimers();
      }
    });

    for (const refetch of ['finished', 'pending'] as const) {
      it(`discards another hook's queued snapshot when the conflict refetch is ${refetch}`, async () => {
        const settlePut = holdEveryPut();
        const { result } = renderHook(() => ({
          layout: useGlobalSettings(),
          outlet: useGlobalSettings(),
        }));
        await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
        const refresh = Promise.withResolvers<MockGetResult>();
        const winner = mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          promptSettings: {
            ...DEFAULT_APP_SETTINGS.promptSettings,
            textSystemPrompt: 'external winner',
          },
        });
        mockGet.mockImplementation(() => refresh.promise);
        useFakeTimers();
        try {
          act(() => result.current.layout.setTextSystemPrompt('layout edit'));
          await advanceTimersByTimeAsync(300);
          expect(mockPut).toHaveBeenCalledTimes(1);
          act(() => result.current.outlet.setTextSystemPrompt('outlet queued before conflict'));
          if (refetch === 'finished') refresh.resolve(winner);
          await settle(
            settlePut[0],
            mockMutationResult(null, {
              value: { error: 'Settings changed', code: 'CONFLICT' },
            })
          );
          expect(mockGet).toHaveBeenCalledTimes(2);
          await advanceTimersByTimeAsync(300);
          expect(mockPut).toHaveBeenCalledTimes(1);
          await act(async () => {
            refresh.resolve(winner);
            await refresh.promise;
          });
          await advanceTimersByTimeAsync(0);
          expect(result.current.outlet.promptSettings.textSystemPrompt).toBe('external winner');
        } finally {
          refresh.resolve(winner);
          // A failing red run may have submitted the stale second PUT. Settle
          // that held request as well so the regression never strands a save.
          for (const complete of settlePut.slice(1)) complete(savedPut('external winner'));
          await restoreRealTimers();
        }
      });
    }

    it('builds a fresh edit and rollback baseline after another hook refreshes a conflict', async () => {
      const settlePut = holdEveryPut();
      const { result } = renderHook(() => ({
        layout: useGlobalSettings(),
        outlet: useGlobalSettings(),
      }));
      await waitFor(() => expect(result.current.layout.isLoading).toBe(false));
      useFakeTimers();
      try {
        act(() => result.current.layout.setTextSystemPrompt('layout edit'));
        await advanceTimersByTimeAsync(300);
        act(() => result.current.outlet.setTextSystemPrompt('old queued edit'));
        mockGet.mockResolvedValue(
          mockQueryResult({
            ...DEFAULT_APP_SETTINGS,
            chatDisplaySettings: EXPANDED_DIFFS,
            promptSettings: {
              ...DEFAULT_APP_SETTINGS.promptSettings,
              textSystemPrompt: 'external winner',
            },
          })
        );
        await settle(
          settlePut[0],
          mockMutationResult(null, {
            value: { error: 'Settings changed', code: 'CONFLICT' },
          })
        );
        act(() => result.current.outlet.setTextSystemPrompt('fresh edit'));
        await advanceTimersByTimeAsync(300);
        expect(mockPut).toHaveBeenCalledTimes(2);
        expect(mockPut.mock.calls[1]?.[0]).toMatchObject({
          chatDisplaySettings: EXPANDED_DIFFS,
          promptSettings: { textSystemPrompt: 'fresh edit' },
        });
        await settle(settlePut[1], failedPut());
        await advanceTimersByTimeAsync(0);
        expect(result.current.outlet.promptSettings.textSystemPrompt).toBe('external winner');
        expect(result.current.outlet.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      } finally {
        for (const complete of settlePut.slice(1)) complete(savedPut('external winner'));
        await restoreRealTimers();
      }
    });

    it('rolls back to the last confirmed value, not to an unconfirmed one', async () => {
      const burstStart = 'persisted baseline';
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          promptSettings: {
            ...DEFAULT_APP_SETTINGS.promptSettings,
            textSystemPrompt: burstStart,
          },
        })
      );

      const settlePut = holdEveryPut();
      const { result } = renderHook(() => useGlobalSettings());

      await waitFor(() => expect(result.current.promptSettings.textSystemPrompt).toBe(burstStart));

      act(() => result.current.setTextSystemPrompt('first'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      act(() => result.current.setTextSystemPrompt('second'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));

      // The first PUT settles while the second is still open, so the burst —
      // and the rollback target it started from — is not over.
      await settle(settlePut[0], savedPut('first'));

      act(() => result.current.setTextSystemPrompt('third'));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(3));

      await settle(settlePut[1], failedPut());
      await settle(settlePut[2], failedPut());

      // 'second' was never persisted: restoring it would leave a value the
      // server rejected on screen, with refetch-on-focus off to correct it.
      await waitFor(() => expect(result.current.promptSettings.textSystemPrompt).toBe(burstStart));
    });
  });

  it('blocks another awaited save after a failed conflict refresh', async () => {
    const { result } = renderHook(() => useGlobalSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    mockPut.mockResolvedValue(
      mockMutationResult(null, {
        value: { error: 'Settings changed', code: 'CONFLICT' },
      })
    );
    mockGet.mockResolvedValue(mockQueryResult(null, { value: { error: 'Refresh unavailable' } }));
    await act(async () => {
      await result.current.updateExternalAgentSettings({}).catch(() => undefined);
    });
    mockPut.mockResolvedValue(mockMutationResult(DEFAULT_APP_SETTINGS));
    let retryError: unknown;
    await act(async () => {
      await result.current.updateExternalAgentSettings({}).catch((error) => {
        retryError = error;
      });
    });
    expect(retryError).toBeInstanceOf(Error);
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it('adds and removes custom rules through the cached app settings state', async () => {
    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.addCustomRule();
    });

    await waitFor(() => expect(result.current.promptSettings.customRules).toHaveLength(1));

    const customRuleId = result.current.promptSettings.customRules[0]?.id;
    expect(customRuleId).toBeTruthy();
    if (!customRuleId) throw new Error('Expected a custom rule id');

    act(() => {
      result.current.removeCustomRule(customRuleId);
    });

    await waitFor(() => expect(result.current.promptSettings.customRules).toEqual([]));
    // The count is deliberately not asserted: the debounce coalesces edits made
    // inside one window, so what has to hold is that the last PUT carries the
    // final state.
    await waitFor(() =>
      expect(mockPut.mock.lastCall?.[0]).toMatchObject({ promptSettings: { customRules: [] } })
    );
  });

  it('resetSettings restores the shared defaults and persists them', async () => {
    mockGet.mockResolvedValue(
      mockQueryResult({
        ...DEFAULT_APP_SETTINGS,
        chatDisplaySettings: COLLAPSED_DIFFS,
        externalApiSettings: { enabled: true },
      })
    );

    const { result } = renderHook(() => useGlobalSettings());

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.resetSettings();
    });

    // The optimistic write lands through React Query's mutate, same as every
    // other setter in this file — a bare synchronous read here is a race.
    await waitFor(() =>
      expect(result.current.chatDisplaySettings).toEqual(DEFAULT_APP_SETTINGS.chatDisplaySettings)
    );
    expect(result.current.externalApiSettings).toEqual(DEFAULT_APP_SETTINGS.externalApiSettings);

    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    // Profile-scoped settings are deliberately absent: this screen resets the
    // preferences it shows, and library locations and first-run progress are
    // owned — and reset — by their own surfaces.
    const { profileSettings: _profileSettings, ...defaultsThisScreenOwns } = DEFAULT_APP_SETTINGS;
    expect(mockPut.mock.calls[0]?.[0]).toEqual(defaultsThisScreenOwns);
  });

  it('leaves profile-scoped settings standing in the cache a reset never sends', async () => {
    // The first-run gate reads onboarding out of this cache entry. Resetting a
    // subtree the PUT does not carry would make the gate act on a value the
    // server never agreed to, and send the person back into the wizard.
    const completed = {
      ...DEFAULT_APP_SETTINGS,
      profileSettings: {
        default: {
          ...DEFAULT_APP_SETTINGS.profileSettings.default,
          onboarding: { welcomeAcknowledged: true, skippedSteps: [], completedAt: 42 },
        },
      },
    };
    mockGet.mockResolvedValue(mockQueryResult(completed));

    // A second observer on the same key, in the same provider: what it sees is
    // what every other surface reading these settings sees.
    const { result } = renderHook(() => ({
      global: useGlobalSettings(),
      cached: useQuery(appSettingsQueryOptions()).data,
    }));
    await waitFor(() => expect(result.current.global.isLoading).toBe(false));

    act(() => {
      result.current.global.resetSettings();
    });
    // React Query announces a cache change on its own `setTimeout(0)`, so the
    // second observer has not re-rendered yet when `act` returns.
    await flushAsyncRender();

    expect(result.current.cached?.profileSettings.default.onboarding.completedAt).toBe(42);
  });

  it('leaves profile-scoped settings out of every save', async () => {
    mockGet.mockResolvedValue(mockQueryResult(DEFAULT_APP_SETTINGS));

    const { result } = renderHook(() => useGlobalSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.setExternalApiEnabled(true);
    });

    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));

    expect(mockPut.mock.calls[0]?.[0]).not.toHaveProperty('profileSettings');
    expect(mockPut.mock.calls[0]?.[0]).toMatchObject({
      externalApiSettings: { enabled: true },
    });
  });
});

describe('useGlobalSettings while library defaults are pending', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockPut.mockReset();
    mockGet.mockResolvedValue(
      mockQueryResult({ ...DEFAULT_APP_SETTINGS, libraryLocationDefaultsPending: true })
    );
  });

  function renderWithCache() {
    return renderHook(() => ({ settings: useGlobalSettings(), queryClient: useQueryClient() }));
  }

  function cachedPending(queryClient: ReturnType<typeof useQueryClient>): boolean {
    return libraryLocationDefaultsPending(
      queryClient.getQueryData<AppSettings>(appSettingsKeys.current())
    );
  }

  it('keeps the cache flagged pending through an optimistic edit, and never sends the flag', async () => {
    let answerPut: ((result: MockPutResult) => void) | undefined;
    mockPut.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerPut = resolve;
        })
    );
    const { result } = renderWithCache();
    await waitFor(() => expect(cachedPending(result.current.queryClient)).toBe(true));

    act(() => result.current.settings.setTextSystemPrompt('edited while detecting'));
    await waitFor(() =>
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe('edited while detecting')
    );

    expect(
      cachedPending(result.current.queryClient),
      'expected cache after optimistic edit: pending | received: detected (placeholder locations would read as real)'
    ).toBe(true);
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0]?.[0]).not.toHaveProperty('libraryLocationDefaultsPending');

    // The PUT answers after detection, so its answer clears the flag.
    act(() => answerPut?.(mockMutationResult(DEFAULT_APP_SETTINGS)));
    await waitFor(() => expect(cachedPending(result.current.queryClient)).toBe(false));
  });

  it('rolls a failed save back to a cache that is still pending', async () => {
    mockPut.mockResolvedValue(
      mockMutationResult(null, { value: { error: 'detection failed before the write' } })
    );
    const { result } = renderWithCache();
    await waitFor(() => expect(cachedPending(result.current.queryClient)).toBe(true));

    act(() => result.current.settings.setTextSystemPrompt('lost edit'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe(
        DEFAULT_APP_SETTINGS.promptSettings.textSystemPrompt
      )
    );

    expect(
      cachedPending(result.current.queryClient),
      'expected cache after rollback: pending | received: detected (the placeholder snapshot lost its flag)'
    ).toBe(true);
  });
});

// A refetch can land at any moment: the realtime ack, the hub's detection event
// or another tab's write. The edits typed since the last answer are only sent
// once the debounce settles, so the refetch must not take them with it.
describe('useGlobalSettings when a refetch lands mid-burst', () => {
  const PROMPT_A = 'typed before the refetch';
  const SIDEBAR_WIDTH_B = 320;
  /** Mirrors `SETTINGS_SAVE_DEBOUNCE_MS` in the hook, which is not exported. */
  const SETTINGS_DEBOUNCE_MS = 300;

  function renderWithCache() {
    return renderHook(() => ({ settings: useGlobalSettings(), queryClient: useQueryClient() }));
  }

  function refetchAppSettings(queryClient: ReturnType<typeof useQueryClient>) {
    return act(async () => {
      await queryClient.invalidateQueries({ queryKey: appSettingsKeys.all });
    });
  }

  /** Types key A and waits until the optimistic value is on screen. */
  async function typePromptA(
    current: () => ReturnType<typeof renderWithCache>['result']['current']
  ) {
    act(() => current().settings.setTextSystemPrompt(PROMPT_A));
    await waitFor(() => expect(current().settings.promptSettings.textSystemPrompt).toBe(PROMPT_A));
  }

  /** The cached prompt, read straight from the query cache with no render in between. */
  function cachedPrompt(queryClient: ReturnType<typeof useQueryClient>): string | undefined {
    return queryClient.getQueryData<AppSettings>(appSettingsKeys.current())?.promptSettings
      .textSystemPrompt;
  }

  /** The If-Match a PUT carried, read without depending on the other headers. */
  function ifMatchOf(callIndex: number): unknown {
    const options = mockPut.mock.calls[callIndex]?.[1] as
      { headers?: Record<string, string> } | undefined;
    return options?.headers?.['if-match'];
  }

  beforeEach(() => {
    mockGet.mockReset();
    mockPut.mockReset();
    mockGet.mockResolvedValue(mockQueryResult({ ...DEFAULT_APP_SETTINGS, revision: '"r1"' }));
    mockPut.mockImplementation((settings: AppSettingsPutBody) =>
      Promise.resolve(mockMutationResult({ ...settings, revision: '"r9"' }))
    );
  });

  it('keeps the unsent key through a same-revision refetch and sends it with the next one', async () => {
    const { result } = renderWithCache();
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

    // The debounce is driven by hand: under real timers a slow runner let the
    // first edit flush on its own before the second one (see the case below).
    useFakeTimers();
    try {
      act(() => result.current.settings.setTextSystemPrompt(PROMPT_A));
      const readsBeforeRefetch = mockGet.mock.calls.length;
      await refetchAppSettings(result.current.queryClient);
      await advanceTimersByTimeAsync(0);
      expect(mockGet.mock.calls.length).toBe(readsBeforeRefetch + 1);

      // Not reverted while it waits for the debounce: the cache the screen and
      // the next edit read from still holds it.
      expect(cachedPrompt(result.current.queryClient)).toBe(PROMPT_A);
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe(PROMPT_A);

      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B));
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      expect(mockPut).toHaveBeenCalledTimes(1);

      const sent = mockPut.mock.calls[0]?.[0] as AppSettingsPutBody;
      expect(
        sent.promptSettings?.textSystemPrompt,
        'expected the PUT to carry key A (typed before the refetch) | received: the refetched value'
      ).toBe(PROMPT_A);
      expect(sent.workspaceSettings?.chatSidebarWidth).toBe(SIDEBAR_WIDTH_B);
      expect(ifMatchOf(0)).toBe('"r1"');
    } finally {
      await restoreRealTimers();
    }
  });

  it('rebases the unsent key over another tab write and sends both on the newer revision', async () => {
    const { result } = renderWithCache();
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

    // Driven by hand for the same reason as the case above.
    useFakeTimers();
    try {
      act(() => result.current.settings.setTextSystemPrompt(PROMPT_A));
      // Another tab saved a different field, so the server is now at r2.
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          chatDisplaySettings: EXPANDED_DIFFS,
        })
      );
      await refetchAppSettings(result.current.queryClient);
      await advanceTimersByTimeAsync(0);

      expect(cachedPrompt(result.current.queryClient)).toBe(PROMPT_A);
      expect(result.current.settings.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe(PROMPT_A);

      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B));
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      expect(mockPut).toHaveBeenCalledTimes(1);

      const sent = mockPut.mock.calls[0]?.[0] as AppSettingsPutBody;
      expect(sent.promptSettings?.textSystemPrompt).toBe(PROMPT_A);
      expect(sent.workspaceSettings?.chatSidebarWidth).toBe(SIDEBAR_WIDTH_B);
      // The other tab's field rides along unchanged rather than being reset.
      expect(sent.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      expect(
        ifMatchOf(0),
        'expected If-Match to name the refetched revision "r2" | received: the revision the burst started on'
      ).toBe('"r2"');

      await advanceTimersByTimeAsync(0);
      expect(result.current.settings.workspaceSettings.chatSidebarWidth).toBe(SIDEBAR_WIDTH_B);
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe(PROMPT_A);
      expect(result.current.settings.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
    } finally {
      await restoreRealTimers();
    }
  });

  it('still converges through the conflict path when the rebased revision is stale too', async () => {
    const { result } = renderWithCache();
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

    // The 300ms debounce is driven by hand. Under real timers the flush raced
    // the test's own awaits: a slow runner let it fire before the second edit,
    // sending r1 (or r2 with a default answer) and then a second PUT.
    useFakeTimers();
    try {
      act(() => result.current.settings.setTextSystemPrompt(PROMPT_A));
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          chatDisplaySettings: EXPANDED_DIFFS,
        })
      );
      await refetchAppSettings(result.current.queryClient);
      await advanceTimersByTimeAsync(0);
      expect(result.current.settings.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B));

      // Yet another write lands before this flush, so r2 is rejected.
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r3"',
          chatDisplaySettings: COLLAPSED_DIFFS,
        })
      );
      mockPut.mockResolvedValueOnce(
        mockMutationResult(null, { value: { error: 'Settings changed', code: 'CONFLICT' } })
      );
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      expect(mockPut).toHaveBeenCalledTimes(1);
      expect(ifMatchOf(0)).toBe('"r2"');

      // The refresh wins: the rejected snapshot is never replayed over it,
      // however long the debounce window runs on afterwards.
      await advanceTimersByTimeAsync(0);
      expect(result.current.settings.chatDisplaySettings).toEqual(COLLAPSED_DIFFS);
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe(
        DEFAULT_APP_SETTINGS.promptSettings.textSystemPrompt
      );
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS * 3);
      expect(
        mockPut.mock.calls.length,
        'expected PUT count after the 409 refresh: 1 | received: the rejected burst was replayed'
      ).toBe(1);

      // And the next edit builds on the refreshed revision.
      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B + 1));
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      expect(mockPut).toHaveBeenCalledTimes(2);
      expect(ifMatchOf(1)).toBe('"r3"');
    } finally {
      await restoreRealTimers();
    }
  });

  // The other ordering the case above used to hit by accident: the debounce of
  // the first edit expires while the refetch is still on its way, so the burst
  // goes out on the revision it was typed on.
  it('sends the burst on its own revision when the debounce expires before the refetch lands', async () => {
    const { result } = renderWithCache();
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

    useFakeTimers();
    try {
      act(() => result.current.settings.setTextSystemPrompt(PROMPT_A));
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      expect(mockPut).toHaveBeenCalledTimes(1);
      expect(
        ifMatchOf(0),
        'expected If-Match "r1" (the revision the burst was typed on) | received: another revision'
      ).toBe('"r1"');

      // A refetch landing afterwards must not queue a second PUT of its own.
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          chatDisplaySettings: EXPANDED_DIFFS,
        })
      );
      await refetchAppSettings(result.current.queryClient);
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS * 3);
      expect(
        mockPut.mock.calls.length,
        'expected PUT count after a late refetch: 1 | received: the settled burst was sent again'
      ).toBe(1);
    } finally {
      await restoreRealTimers();
    }
  });

  // The ordering behind the second Windows flake: the first edit's debounce
  // expires after the refetch re-anchored the burst on r2 but before the next
  // edit. That flush is a legitimate PUT on r2; a 409 on the next one must
  // still refresh without replaying.
  it('does not replay a rejected burst when an earlier flush already went out on the rebased revision', async () => {
    const { result } = renderWithCache();
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

    useFakeTimers();
    try {
      act(() => result.current.settings.setTextSystemPrompt(PROMPT_A));
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          chatDisplaySettings: EXPANDED_DIFFS,
        })
      );
      await refetchAppSettings(result.current.queryClient);
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      expect(mockPut).toHaveBeenCalledTimes(1);
      expect(ifMatchOf(0)).toBe('"r2"');
      await advanceTimersByTimeAsync(0);

      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r3"',
          chatDisplaySettings: COLLAPSED_DIFFS,
        })
      );
      mockPut.mockResolvedValueOnce(
        mockMutationResult(null, { value: { error: 'Settings changed', code: 'CONFLICT' } })
      );
      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B));
      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS);
      await advanceTimersByTimeAsync(0);
      expect(mockPut).toHaveBeenCalledTimes(2);

      await advanceTimersByTimeAsync(SETTINGS_DEBOUNCE_MS * 3);
      expect(
        mockPut.mock.calls.length,
        'expected PUT count after the 409 refresh: 2 | received: the rejected burst was replayed'
      ).toBe(2);
      expect(result.current.settings.chatDisplaySettings).toEqual(COLLAPSED_DIFFS);
    } finally {
      await restoreRealTimers();
    }
  });

  it('keeps a key that is still in flight when a same-revision refetch lands', async () => {
    let answerPut: ((result: MockPutResult) => void) | undefined;
    mockPut.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerPut = resolve;
        })
    );
    const { result } = renderWithCache();
    await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

    await typePromptA(() => result.current);
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    await refetchAppSettings(result.current.queryClient);

    // The PUT has not answered, so the server still holds the old value: the
    // screen must not show the edit reverting underneath the user.
    expect(cachedPrompt(result.current.queryClient)).toBe(PROMPT_A);

    act(() => {
      answerPut?.(
        mockMutationResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: PROMPT_A },
        })
      );
    });
    await waitFor(() =>
      expect(result.current.settings.promptSettings.textSystemPrompt).toBe(PROMPT_A)
    );
  });

  /** Holds every PUT open so the test decides when, and how, each one answers. */
  function holdEveryPut(): Array<(result: MockPutResult) => void> {
    const answerPut: Array<(result: MockPutResult) => void> = [];
    mockPut.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerPut.push(resolve);
        })
    );
    return answerPut;
  }

  /** Answers a held PUT and lets its mutation callbacks finish before returning. */
  async function answer(
    answerPut: ((result: MockPutResult) => void) | undefined,
    putResult: MockPutResult
  ): Promise<void> {
    await act(async () => {
      answerPut?.(putResult);
      await Promise.resolve();
    });
  }

  function cachedSettings(queryClient: ReturnType<typeof useQueryClient>) {
    return queryClient.getQueryData<AppSettings & { revision?: string }>(appSettingsKeys.current());
  }

  describe('several consumers of the same cache', () => {
    function renderTwoConsumers() {
      return renderHook(() => ({
        first: useGlobalSettings(),
        second: useGlobalSettings(),
        queryClient: useQueryClient(),
      }));
    }

    const OTHER_TAB_REFETCH = {
      ...DEFAULT_APP_SETTINGS,
      revision: '"r2"',
      chatDisplaySettings: EXPANDED_DIFFS,
    };

    it('rebases once for an idle second consumer and sends the same save', async () => {
      const { result } = renderTwoConsumers();
      await waitFor(() => expect(result.current.first.isLoading).toBe(false));

      act(() => result.current.first.setTextSystemPrompt(PROMPT_A));
      mockGet.mockResolvedValue(mockQueryResult(OTHER_TAB_REFETCH));
      await refetchAppSettings(result.current.queryClient);

      // Both surfaces read one cache, and only the consumer that owns the burst
      // may touch it: the idle one has no baseline and must leave it alone.
      // Read through `result.current` each time: a captured consumer is a
      // snapshot of one render.
      for (const consumerOf of [() => result.current.first, () => result.current.second]) {
        await waitFor(() => expect(consumerOf().chatDisplaySettings).toEqual(EXPANDED_DIFFS));
        expect(consumerOf().promptSettings.textSystemPrompt).toBe(PROMPT_A);
      }

      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      const sent = mockPut.mock.calls[0]?.[0] as AppSettingsPutBody;
      expect(sent.promptSettings?.textSystemPrompt).toBe(PROMPT_A);
      expect(sent.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      expect(ifMatchOf(0)).toBe('"r2"');
    });

    it('keeps both consumers unsent edits when each rebases over the same refetch', async () => {
      const { result } = renderTwoConsumers();
      await waitFor(() => expect(result.current.first.isLoading).toBe(false));

      // The second consumer builds on the cache the first one already edited,
      // so each rebase starts from the other's result. That composes: the
      // later listener reads the earlier one's rebased cache as its "fetched"
      // state and re-applies only its own edited fields on top, so neither
      // edit is lost from the shared cache.
      act(() => result.current.first.setTextSystemPrompt(PROMPT_A));
      act(() => result.current.second.setChatSidebarWidth(SIDEBAR_WIDTH_B));
      mockGet.mockResolvedValue(mockQueryResult(OTHER_TAB_REFETCH));
      await refetchAppSettings(result.current.queryClient);

      const rebased = cachedSettings(result.current.queryClient);
      expect(
        rebased?.promptSettings.textSystemPrompt,
        "expected the first consumer's unsent prompt in the shared cache | received: the fetched value"
      ).toBe(PROMPT_A);
      expect(
        rebased?.workspaceSettings.chatSidebarWidth,
        "expected the second consumer's unsent sidebar width in the shared cache | received: the fetched value"
      ).toBe(SIDEBAR_WIDTH_B);
      expect(rebased?.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      expect(rebased?.revision).toBe('"r2"');
    });
  });

  describe('an in-flight save answering after a rebase', () => {
    it('rolls a failed save back to the rebased snapshot, not the one the burst started on', async () => {
      const answerPut = holdEveryPut();
      const { result } = renderWithCache();
      await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

      await typePromptA(() => result.current);
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      expect(ifMatchOf(0)).toBe('"r1"');

      // Another tab saved image quality, so the refetch lands on r2 and the
      // cache becomes r2 plus this tab's still-unanswered key A.
      mockGet.mockResolvedValue(
        mockQueryResult({
          ...DEFAULT_APP_SETTINGS,
          revision: '"r2"',
          chatDisplaySettings: EXPANDED_DIFFS,
        })
      );
      await refetchAppSettings(result.current.queryClient);
      expect(cachedSettings(result.current.queryClient)?.revision).toBe('"r2"');

      // A non-conflict failure: the server never took key A.
      await answer(
        answerPut[0],
        mockMutationResult(null, { value: { error: 'settings write failed' } })
      );
      await waitFor(() => expect(cachedPrompt(result.current.queryClient)).not.toBe(PROMPT_A));

      const rolledBack = cachedSettings(result.current.queryClient);
      expect(
        rolledBack?.revision,
        'expected the rollback to keep the refetched revision "r2" | received: the revision the burst started on'
      ).toBe('"r2"');
      expect(
        rolledBack?.chatDisplaySettings,
        "expected the other tab's expanded diffs to stay on screen | received: the pre-refetch value"
      ).toEqual(EXPANDED_DIFFS);

      // The next edit therefore builds on r2 instead of a guaranteed 409.
      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
      expect(ifMatchOf(1)).toBe('"r2"');
    });

    it('keeps an edit queued behind a save whose own commit the refetch already holds', async () => {
      const answerPut = holdEveryPut();
      const { result } = renderWithCache();
      await waitFor(() => expect(result.current.settings.isLoading).toBe(false));

      await typePromptA(() => result.current);
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      act(() => result.current.settings.setChatSidebarWidth(SIDEBAR_WIDTH_B));

      // PUT1 committed as r2 before it answered, and another reader (a second
      // tab's echo, the detection event) refetched in that gap.
      const committedByPut1 = {
        ...DEFAULT_APP_SETTINGS,
        revision: '"r2"',
        promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: PROMPT_A },
      };
      mockGet.mockResolvedValue(mockQueryResult(committedByPut1));
      await refetchAppSettings(result.current.queryClient);
      expect(cachedSettings(result.current.queryClient)?.workspaceSettings.chatSidebarWidth).toBe(
        SIDEBAR_WIDTH_B
      );

      await answer(answerPut[0], mockMutationResult(committedByPut1));
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));

      expect(
        cachedSettings(result.current.queryClient)?.workspaceSettings.chatSidebarWidth,
        'expected the queued edit to stay in the cache while its save is in flight | received: the value PUT1 confirmed'
      ).toBe(SIDEBAR_WIDTH_B);
      expect(
        (mockPut.mock.calls[1]?.[0] as AppSettingsPutBody).workspaceSettings?.chatSidebarWidth
      ).toBe(SIDEBAR_WIDTH_B);
      expect(ifMatchOf(1)).toBe('"r2"');

      // A keystroke now builds on the cache, so losing the edit there would
      // silently overwrite it with the old value.
      act(() => result.current.settings.setDiffPreviewMode('expanded'));
      await answer(
        answerPut[1],
        mockMutationResult({
          ...committedByPut1,
          workspaceSettings: {
            ...DEFAULT_APP_SETTINGS.workspaceSettings,
            chatSidebarWidth: SIDEBAR_WIDTH_B,
          },
          revision: '"r3"',
        })
      );
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(3));
      const lastPut = mockPut.mock.calls[2]?.[0] as AppSettingsPutBody;
      expect(lastPut.chatDisplaySettings).toEqual(EXPANDED_DIFFS);
      expect(
        lastPut.workspaceSettings?.chatSidebarWidth,
        'expected the third PUT to still carry the queued edit | received: the pre-edit value'
      ).toBe(SIDEBAR_WIDTH_B);
    });
  });
});
