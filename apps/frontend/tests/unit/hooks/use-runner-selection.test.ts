import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { UpdateChatBody } from '@mangostudio/shared/chat';
import { en } from '@mangostudio/shared/i18n';
import { createMockChat } from '@mangostudio/shared/test-utils';

import type { ChatWithContext } from '../../../src/features/chat/queries';
import { ApiError } from '../../../src/lib/utils';
import { act, renderHook, screen, waitFor } from '../../support/harness/render';

const BUILT_IN_AGENTS = [
  { id: 'default', name: 'Default' },
  { id: 'explore', name: 'Explore' },
];
/** What the faked agent list answers. */
let listedAgents = BUILT_IN_AGENTS;

void mock.module('../../../src/features/settings/agents/queries', () => ({
  agentSettingsKeys: { all: ['agent-settings'] },
  agentSettingsListQueryOptions: () => ({
    queryKey: ['agent-settings', 'test'],
    queryFn: () => Promise.resolve({ agents: listedAgents }),
  }),
}));

// Static imports are evaluated before any statement above runs, so the hook
// has to come in afterwards or it binds the real agent settings queries.
const { useRunnerSelection } = await import('../../../src/hooks/use-runner-selection');

const CHAT: ChatWithContext = createMockChat({
  id: 'chat-1',
  title: 'Workspace chat',
  createdAt: 1,
  updatedAt: 1,
  workdir: null,
});

type FieldWrite = (chatId: string, value: unknown) => Promise<void>;

/**
 * Stands in for `updateChat`, handing each write to the fake of the one field it
 * carries. This hook never writes two fields together, so any other body fails.
 */
function fakeUpdateChat(writes: {
  updateChatRunner: FieldWrite;
  updateChatRunnerPermissions: FieldWrite;
  updateChatWorkdir: FieldWrite;
}) {
  return (chatId: string, updates: UpdateChatBody): Promise<void> => {
    const fields = Object.keys(updates);
    const [field] = fields;
    if (fields.length === 1 && field === 'runner') {
      return writes.updateChatRunner(chatId, updates.runner);
    }
    if (fields.length === 1 && field === 'runnerPermissions') {
      return writes.updateChatRunnerPermissions(chatId, updates.runnerPermissions);
    }
    if (fields.length === 1 && field === 'workdir') {
      return writes.updateChatWorkdir(chatId, updates.workdir);
    }
    throw new Error(
      `(updateChat): expected one of: runner, runnerPermissions, workdir | received: ${fields.join(', ')}`
    );
  };
}

describe('useRunnerSelection workdir binding', () => {
  const updateChatRunner = jest.fn(() => Promise.resolve());
  const updateChatRunnerPermissions = jest.fn(() => Promise.resolve());
  const updateChatWorkdir = jest.fn(() => Promise.resolve());
  const addRecentWorkdir = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('applies the default workdir the first time a chat without one is observed', async () => {
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: CHAT,
        currentChatHasTurns: false,
        defaultWorkdir: '/srv/projects/default',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    await waitFor(() =>
      expect(updateChatWorkdir).toHaveBeenCalledWith(CHAT.id, '/srv/projects/default')
    );
    expect(result.current.isWorkdirPickerOpen).toBe(false);
  });

  it('opens the picker when the chat has no workdir and no default is configured', async () => {
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: CHAT,
        currentChatHasTurns: false,
        defaultWorkdir: '',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    await waitFor(() => expect(result.current.isWorkdirPickerOpen).toBe(true));
  });

  // Every chat of a version without folders, after the update: opening one to read
  // it asked for a folder on each load, or stored the default in it.
  it.each([
    { defaultWorkdir: '', instead: 'opening the picker' },
    { defaultWorkdir: '/srv/projects/default', instead: 'storing the default' },
  ])('leaves a chat with messages alone, without $instead', async ({ defaultWorkdir }) => {
    const { result, rerender } = renderHook(
      ({ currentChatHasTurns }: { currentChatHasTurns: boolean }) =>
        useRunnerSelection({
          currentChatId: CHAT.id,
          currentChat: CHAT,
          currentChatHasTurns,
          defaultWorkdir,
          updateChat: fakeUpdateChat({
            updateChatRunner,
            updateChatRunnerPermissions,
            updateChatWorkdir,
          }),
          addRecentWorkdir,
        }),
      { initialProps: { currentChatHasTurns: true } }
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect({
      picker: result.current.isWorkdirPickerOpen,
      writes: updateChatWorkdir.mock.calls.length,
    }).toEqual({ picker: false, writes: 0 });

    // An unloaded transcript counts as having turns. Once it says it is empty, the
    // chat gets what a new chat gets.
    rerender({ currentChatHasTurns: false });
    await waitFor(() =>
      expect(result.current.isWorkdirPickerOpen || updateChatWorkdir.mock.calls.length === 1).toBe(
        true
      )
    );
  });

  /**
   * `workspaceSettings.defaultWorkdir` is one path with no machine attached —
   * it is picked in Settings against the hub. Sending it to another machine
   * either fails after a round trip to a runtime that may be a cold dial, or,
   * where a same-named directory happens to exist, succeeds and silently binds
   * the chat to the wrong project.
   */
  it('never sends the hub default to a chat on another machine', async () => {
    const remote = { ...CHAT, environmentId: 'ubuntu-box' };
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: remote.id,
        currentChat: remote,
        currentChatHasTurns: false,
        defaultWorkdir: '/srv/projects/default',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    // The picker browses through the chat, so it lists the machine the chat is
    // on — which is what makes asking the right move rather than a fallback.
    await waitFor(() => expect(result.current.isWorkdirPickerOpen).toBe(true));
    expect(updateChatWorkdir).not.toHaveBeenCalled();
  });

  it('binds a selected workdir, records it as recent, and closes the picker', async () => {
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: CHAT,
        currentChatHasTurns: false,
        defaultWorkdir: '',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    await act(async () => {
      await result.current.selectWorkdir('/srv/projects/mango');
    });

    expect(updateChatWorkdir).toHaveBeenCalledWith(CHAT.id, '/srv/projects/mango');
    expect(addRecentWorkdir).toHaveBeenCalledWith('/srv/projects/mango');
    expect(result.current.isWorkdirPickerOpen).toBe(false);
  });

  it('keeps a folder picked for a chat on another machine out of the recent list', async () => {
    const remote = { ...CHAT, environmentId: 'ubuntu-box' };
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: remote.id,
        currentChat: remote,
        currentChatHasTurns: false,
        defaultWorkdir: '',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    await act(async () => {
      await result.current.selectWorkdir('/srv/projects/mango');
    });

    expect(updateChatWorkdir).toHaveBeenCalledWith(remote.id, '/srv/projects/mango');
    expect(addRecentWorkdir).not.toHaveBeenCalled();
    expect(result.current.isWorkdirPickerOpen).toBe(false);
  });

  /**
   * `handleNewChatWithRunner` creates a *local* chat and only then repoints it
   * to the runner's machine. The intermediate record is observable for the
   * whole repoint request; defaulting against it would send the hub path to a
   * chat about to be remote, and marking it would rob the repointed chat of
   * its picker. The hold defers the effect — including the marking — until the
   * setup settles, and the effect then acts on the record's final machine.
   */
  it('defers defaulting while a hold is open, then acts on the settled record', async () => {
    const { promise: setupDone, resolve: releaseSetup } = Promise.withResolvers<void>();

    const { result, rerender } = renderHook(
      (props: { currentChat: ChatWithContext | null }) =>
        useRunnerSelection({
          currentChatId: CHAT.id,
          currentChat: props.currentChat,
          currentChatHasTurns: false,
          defaultWorkdir: '/srv/projects/default',
          updateChat: fakeUpdateChat({
            updateChatRunner,
            updateChatRunnerPermissions,
            updateChatWorkdir,
          }),
          addRecentWorkdir,
        }),
      { initialProps: { currentChat: null as ChatWithContext | null } }
    );

    let held: Promise<void> = Promise.resolve();
    act(() => {
      held = result.current.holdWorkdirDefault(() => setupDone);
    });
    // Creation publishes the local record with no workdir while the repoint is
    // still in flight — exactly the window the hold exists for.
    rerender({ currentChat: CHAT });
    expect(updateChatWorkdir).not.toHaveBeenCalled();

    // The repoint lands in the cache before the hold releases: the update
    // mutation writes the record in onSuccess, which runs before the awaited
    // call resolves inside the held task.
    rerender({ currentChat: { ...CHAT, environmentId: 'ubuntu-box' } });
    expect(updateChatWorkdir).not.toHaveBeenCalled();

    await act(async () => {
      releaseSetup();
      await held;
    });

    // Not marked as defaulted during the hold: the settled remote record still
    // gets its picker, and the hub path was never sent anywhere.
    await waitFor(() => expect(result.current.isWorkdirPickerOpen).toBe(true));
    expect(updateChatWorkdir).not.toHaveBeenCalled();
  });

  it('waits for the chat record before defaulting, so a loading chat is never overwritten', async () => {
    const { rerender } = renderHook(
      (props: { currentChat: ChatWithContext | null }) =>
        useRunnerSelection({
          currentChatId: CHAT.id,
          currentChat: props.currentChat,
          currentChatHasTurns: false,
          defaultWorkdir: '/srv/projects/default',
          updateChat: fakeUpdateChat({
            updateChatRunner,
            updateChatRunnerPermissions,
            updateChatWorkdir,
          }),
          addRecentWorkdir,
        }),
      { initialProps: { currentChat: null as ChatWithContext | null } }
    );

    // The id is selected but the row has not arrived; a null record is not
    // evidence that the chat has no workdir.
    expect(updateChatWorkdir).not.toHaveBeenCalled();

    rerender({ currentChat: { ...CHAT, workdir: '/srv/projects/persisted' } });

    await waitFor(() => expect(updateChatWorkdir).not.toHaveBeenCalled());
  });
});

describe('useRunnerSelection binding a chat created mid-submit', () => {
  const updateChatRunner = jest.fn(() => Promise.resolve());
  const updateChatRunnerPermissions = jest.fn(() => Promise.resolve());
  const updateChatWorkdir = jest.fn(() => Promise.resolve());
  const addRecentWorkdir = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  interface SelectionProps {
    readonly currentChatId: string | null;
    readonly currentChat: ChatWithContext | null;
  }

  const EMPTY_STATE: SelectionProps = { currentChatId: null, currentChat: null };

  function renderOnEmptyState(defaultWorkdir: string) {
    return renderHook(
      (props: SelectionProps) =>
        useRunnerSelection({
          ...props,
          currentChatHasTurns: false,
          defaultWorkdir,
          updateChat: fakeUpdateChat({
            updateChatRunner,
            updateChatRunnerPermissions,
            updateChatWorkdir,
          }),
          addRecentWorkdir,
        }),
      { initialProps: EMPTY_STATE }
    );
  }

  it('persists the agent picked before any chat existed', async () => {
    const { result, rerender } = renderOnEmptyState('/srv/projects/default');

    act(() => result.current.setRunnerAgentId('explore'));
    expect(updateChatRunner).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.bindNewChat('chat-new');
    });

    expect(updateChatRunner).toHaveBeenCalledWith('chat-new', {
      kind: 'mangostudio',
      agentId: 'explore',
    });

    // `createChat` selects the new id, and the chat cache holds the runner by
    // the time its write resolves.
    rerender({
      currentChatId: 'chat-new',
      currentChat: {
        ...CHAT,
        id: 'chat-new',
        workdir: '/srv/projects/default',
        runner: { kind: 'mangostudio', agentId: 'explore' },
      },
    });

    expect(result.current.selectedAgentId).toBe('explore');
  });

  it('returns no selection to run on after a rejected persist, and says why it was not saved', async () => {
    const reason = 'That agent profile was deleted.';
    const rejectingUpdateChatRunner = jest.fn(() =>
      Promise.reject(new ApiError({ error: reason }))
    );
    const { result } = renderHook(
      (props: SelectionProps) =>
        useRunnerSelection({
          ...props,
          currentChatHasTurns: false,
          defaultWorkdir: '/srv/projects/default',
          updateChat: fakeUpdateChat({
            updateChatRunner: rejectingUpdateChatRunner,
            updateChatRunnerPermissions,
            updateChatWorkdir,
          }),
          addRecentWorkdir,
        }),
      { initialProps: EMPTY_STATE }
    );

    act(() => result.current.setRunnerAgentId('explore'));

    let selection: Awaited<ReturnType<typeof result.current.bindNewChat>> | undefined;
    await act(async () => {
      selection = await result.current.bindNewChat('chat-new');
    });

    // The chat holds the default agent, which is not the one the user chose, so
    // the caller gets nothing to start a turn on.
    expect(selection).toBeNull();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(updateChatWorkdir).toHaveBeenCalledWith('chat-new', '/srv/projects/default');
  });

  it('persists the permissions picked before any chat existed', async () => {
    const { result, rerender } = renderOnEmptyState('/srv/projects/default');

    act(() => result.current.setRunnerTarget('codex'));
    act(() =>
      result.current.setRunnerPermissions({ level: 'full-access', routing: 'auto-review' })
    );
    expect(updateChatRunnerPermissions).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.bindNewChat('chat-new');
    });

    // Awaited inside `bindNewChat`, so the pair is stored before the caller
    // opens the first turn — otherwise that turn runs on the chat defaults and
    // the composer chip claims a level the vendor never received.
    expect(updateChatRunnerPermissions).toHaveBeenCalledWith('chat-new', {
      level: 'full-access',
      routing: 'auto-review',
    });

    rerender({
      currentChatId: 'chat-new',
      currentChat: {
        ...CHAT,
        id: 'chat-new',
        workdir: '/srv/projects/default',
        runnerPermissions: { level: 'full-access', routing: 'auto-review' },
      },
    });

    expect(result.current.runnerPermissions).toEqual({
      level: 'full-access',
      routing: 'auto-review',
    });
  });

  it('takes the optimistic permissions back when the bind write is rejected', async () => {
    const rejecting = jest.fn(() => Promise.reject(new Error('nope')));
    const { result } = renderHook(
      (props: SelectionProps) =>
        useRunnerSelection({
          ...props,
          currentChatHasTurns: false,
          defaultWorkdir: '/srv/projects/default',
          updateChat: fakeUpdateChat({
            updateChatRunner,
            updateChatRunnerPermissions: rejecting,
            updateChatWorkdir,
          }),
          addRecentWorkdir,
        }),
      { initialProps: EMPTY_STATE }
    );

    act(() =>
      result.current.setRunnerPermissions({ level: 'full-access', routing: 'auto-review' })
    );
    await act(async () => {
      expect(await result.current.bindNewChat('chat-new')).toBeNull();
    });

    expect(rejecting).toHaveBeenCalled();
    expect(screen.getByText(en.chat.permissionsChangeFailed)).toBeInTheDocument();
    expect(result.current.runnerPermissions).not.toEqual({
      level: 'full-access',
      routing: 'auto-review',
    });
  });

  it('applies the default workdir before the first turn opens', async () => {
    const { result } = renderOnEmptyState('/srv/projects/default');

    await act(async () => {
      await result.current.bindNewChat('chat-new');
      // `bindNewChat` resolves the moment its own awaits settle, but the
      // agent-selection state it returns updates a tick later — give it room
      // to run inside `act` rather than after.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(updateChatWorkdir).toHaveBeenCalledWith('chat-new', '/srv/projects/default');
    expect(addRecentWorkdir).toHaveBeenCalledWith('/srv/projects/default');
  });

  it('opens the picker when no default workdir is configured', async () => {
    const { result } = renderOnEmptyState('');

    await act(async () => {
      await result.current.bindNewChat('chat-new');
    });

    expect(updateChatWorkdir).not.toHaveBeenCalled();
    expect(result.current.isWorkdirPickerOpen).toBe(true);
  });

  it('does not re-apply the default once the chat record arrives', async () => {
    const { result, rerender } = renderOnEmptyState('/srv/projects/default');

    await act(async () => {
      await result.current.bindNewChat('chat-new');
    });

    rerender({
      currentChatId: 'chat-new',
      currentChat: { ...CHAT, id: 'chat-new', workdir: null },
    });

    await waitFor(() => expect(updateChatWorkdir).toHaveBeenCalledTimes(1));
  });
});

describe('useRunnerSelection agent selection', () => {
  const updateChatWorkdir = jest.fn(() => Promise.resolve());
  const addRecentWorkdir = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('shows the chosen agent optimistically', async () => {
    const updateChatRunner = jest.fn(() => Promise.resolve());
    const updateChatRunnerPermissions = jest.fn(() => Promise.resolve());
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: { ...CHAT, workdir: '/srv/projects/bound' },
        currentChatHasTurns: false,
        defaultWorkdir: '/srv/projects/default',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    act(() => result.current.setRunnerAgentId('explore'));

    await waitFor(() => expect(result.current.selectedAgentId).toBe('explore'));
    expect(updateChatRunner).toHaveBeenCalledWith(CHAT.id, {
      kind: 'mangostudio',
      agentId: 'explore',
    });
  });

  it('takes the optimistic selection back when the write is rejected', async () => {
    const updateChatRunner = jest.fn(() => Promise.reject(new Error('nope')));
    const updateChatRunnerPermissions = jest.fn(() => Promise.resolve());
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: { ...CHAT, workdir: '/srv/projects/bound' },
        currentChatHasTurns: false,
        defaultWorkdir: '/srv/projects/default',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );

    act(() => result.current.setRunnerAgentId('explore'));

    // Falling back to the persisted runner keeps the picker and every
    // subsequent turn agreeing with what the chat actually stores.
    await waitFor(() => expect(result.current.selectedAgentId).toBe('default'));
  });
});

describe('useRunnerSelection whenRunnerPersisted', () => {
  const updateChatWorkdir = jest.fn(() => Promise.resolve());
  const updateChatRunnerPermissions = jest.fn(() => Promise.resolve());
  const addRecentWorkdir = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function renderSelection(updateChatRunner: () => Promise<void>) {
    return renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: { ...CHAT, workdir: '/srv/projects/bound' },
        currentChatHasTurns: false,
        defaultWorkdir: '/srv/projects/default',
        updateChat: fakeUpdateChat({
          updateChatRunner,
          updateChatRunnerPermissions,
          updateChatWorkdir,
        }),
        addRecentWorkdir,
      })
    );
  }

  // The hub dispatches on the stored runner, so a turn opened while the switch
  // is still in flight would run on the runner being replaced.
  it('waits for a switch that has not been answered yet', async () => {
    let settle: (() => void) | undefined;
    const updateChatRunner = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    );
    const { result } = renderSelection(updateChatRunner);

    act(() => result.current.setRunnerTarget('codex'));

    let waited = false;
    const pending = result.current.whenRunnerPersisted(CHAT.id).then(() => {
      waited = true;
    });
    await Promise.resolve();
    expect(waited).toBe(false);

    await act(async () => {
      settle?.();
      await pending;
      // The switch's own state settling lands a tick behind `pending` —
      // give it room to run inside `act` rather than after.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(waited).toBe(true);
  });

  it('resolves immediately when no switch is open', async () => {
    const updateChatRunner = jest.fn(() => Promise.resolve());
    const { result } = renderSelection(updateChatRunner);

    await expect(result.current.whenRunnerPersisted(CHAT.id)).resolves.toBe(true);
    expect(updateChatRunner).not.toHaveBeenCalled();
  });

  // A rejected write must not leave the gate closed for every later send.
  it('stops waiting once a rejected switch settles', async () => {
    const updateChatRunner = jest.fn(() => Promise.reject(new Error('nope')));
    const { result } = renderSelection(updateChatRunner);

    act(() => result.current.setRunnerTarget('codex'));

    // The rejection's `.catch` handler updates state, so the wait for it has
    // to sit inside `act`, not around it.
    await act(async () => {
      await expect(result.current.whenRunnerPersisted(CHAT.id)).resolves.toBe(false);
    });
    await waitFor(() =>
      expect(result.current.runner).toEqual({
        kind: 'mangostudio',
        agentId: 'default',
      })
    );
    // The refusal belonged to the send that waited for it.
    await expect(result.current.whenRunnerPersisted(CHAT.id)).resolves.toBe(true);
    expect(screen.getAllByText(en.chat.runnerChangeFailed)).toHaveLength(1);
  });
});

/**
 * One chat as the hub stores it, answering each write only when the test says
 * so. `updateChat` patches the record before it resolves, as the chat cache does.
 */
class FakeStoredChat {
  record: ChatWithContext = { ...CHAT, workdir: '/srv/projects/bound' };
  readonly received: UpdateChatBody[] = [];
  private readonly answers: Array<(refused: boolean) => void> = [];

  readonly updateChat = (_chatId: string, updates: UpdateChatBody): Promise<void> => {
    this.received.push(updates);
    return new Promise((resolve, reject) => {
      this.answers.push((refused) => {
        if (refused) {
          reject(new Error('refused'));
          return;
        }
        this.record = { ...this.record, ...updates };
        resolve();
      });
    });
  };

  /** Answers the oldest open write and lets its settling reach the hook. */
  async answerNext({ refused = false } = {}): Promise<void> {
    const answer = this.answers.shift();
    if (!answer) throw new Error('(chat write): expected an open write | received: none');
    await act(async () => {
      answer(refused);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('useRunnerSelection stored selection', () => {
  const READ_ONLY = { level: 'read-only' } as const;
  const FULL_ACCESS = { level: 'full-access' } as const;

  function renderStored(stored: FakeStoredChat) {
    return renderHook(() =>
      useRunnerSelection({
        currentChatId: CHAT.id,
        currentChat: stored.record,
        currentChatHasTurns: false,
        defaultWorkdir: '',
        updateChat: stored.updateChat,
        addRecentWorkdir: () => undefined,
      })
    );
  }

  it('shows what another tab stores after its own write succeeded', async () => {
    const stored = new FakeStoredChat();
    const { result, rerender } = renderStored(stored);

    act(() => result.current.setRunnerPermissions(READ_ONLY));
    act(() => result.current.setRunnerTarget('codex'));
    await stored.answerNext();
    await stored.answerNext();
    expect(result.current.runnerPermissions).toEqual(READ_ONLY);
    expect(result.current.runner).toEqual({ kind: 'external', targetId: 'codex' });

    stored.record = {
      ...stored.record,
      runnerPermissions: FULL_ACCESS,
      runner: { kind: 'mangostudio', agentId: 'explore' },
    };
    rerender();

    expect(result.current.runnerPermissions).toEqual(FULL_ACCESS);
    expect(result.current.runner).toEqual({ kind: 'mangostudio', agentId: 'explore' });
  });

  it('keeps the newest choice while an older write settles, and stores it last', async () => {
    const stored = new FakeStoredChat();
    const { result } = renderStored(stored);

    act(() => result.current.setRunnerPermissions(READ_ONLY));
    act(() => result.current.setRunnerPermissions(FULL_ACCESS));
    expect(stored.received).toEqual([{ runnerPermissions: READ_ONLY }]);

    await stored.answerNext();
    expect(result.current.runnerPermissions).toEqual(FULL_ACCESS);

    await stored.answerNext();
    expect(result.current.runnerPermissions).toEqual(FULL_ACCESS);
    expect(stored.record.runnerPermissions).toEqual(FULL_ACCESS);
  });

  it('holds a send until a permission change is stored', async () => {
    const stored = new FakeStoredChat();
    const { result } = renderStored(stored);

    act(() => result.current.setRunnerPermissions(READ_ONLY));
    let permissionsAtSend: unknown = 'not sent';
    const send = result.current.whenRunnerPersisted(CHAT.id).then(() => {
      permissionsAtSend = stored.record.runnerPermissions;
    });
    // Room for a send that does not wait to go out first.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(permissionsAtSend).toBe('not sent');

    await stored.answerNext();
    await send;
    expect(permissionsAtSend).toEqual(READ_ONLY);
  });

  // Stricter permissions, then another runner: the last write alone would say "stored".
  it('stops a send for a refused permission change although a later runner change was stored', async () => {
    const stored = new FakeStoredChat();
    const { result } = renderStored(stored);

    act(() => result.current.setRunnerPermissions(READ_ONLY));
    act(() => result.current.setRunnerTarget('codex'));
    const mayRun = result.current.whenRunnerPersisted(CHAT.id);
    const otherChatMayRun = result.current.whenRunnerPersisted('chat-elsewhere');
    await stored.answerNext({ refused: true });
    await stored.answerNext();

    expect(await mayRun).toBe(false);
    expect(await otherChatMayRun).toBe(true);
    expect(screen.getByText(en.chat.permissionsChangeFailed)).toBeInTheDocument();
  });

  it('lets a send go when the choice after a refused one was stored', async () => {
    const stored = new FakeStoredChat();
    const { result } = renderStored(stored);

    act(() => result.current.setRunnerPermissions(FULL_ACCESS));
    act(() => result.current.setRunnerPermissions(READ_ONLY));
    const mayRun = result.current.whenRunnerPersisted(CHAT.id);
    await stored.answerNext({ refused: true });
    await stored.answerNext();

    expect(await mayRun).toBe(true);
    expect(stored.record.runnerPermissions).toEqual(READ_ONLY);
  });
});

describe('useRunnerSelection with a deleted agent', () => {
  const chat: ChatWithContext = {
    ...CHAT,
    runner: { kind: 'mangostudio', agentId: 'user:writer' },
  };
  const write = jest.fn(() => Promise.resolve());

  beforeEach(() => {
    jest.clearAllMocks();
    listedAgents = BUILT_IN_AGENTS.filter((agent) => agent.id === 'default');
  });

  afterEach(() => {
    listedAgents = BUILT_IN_AGENTS;
  });

  it('shows Default, names the stored agent to the hub and writes nothing', async () => {
    const { result } = renderHook(() =>
      useRunnerSelection({
        currentChatId: chat.id,
        currentChat: chat,
        currentChatHasTurns: true,
        defaultWorkdir: '',
        updateChat: fakeUpdateChat({
          updateChatRunner: write,
          updateChatRunnerPermissions: write,
          updateChatWorkdir: write,
        }),
        addRecentWorkdir: jest.fn(),
      })
    );

    // Until the list answers, nothing says the agent is gone.
    expect(result.current.selectedAgentId).toBe('user:writer');
    await waitFor(() => expect(result.current.selectedAgentId).toBe('default'));
    expect(result.current.runner).toEqual({ kind: 'mangostudio', agentId: 'default' });
    expect(result.current.selectedAgent?.name).toBe('Default');
    expect(result.current.turnAgentId).toBe('user:writer');
    expect(write).not.toHaveBeenCalled();
  });
});
