/**
 * The route actions the shell hands around. Both collaborators are injected, so
 * nothing here needs a router or the chat queries — which is the point of the
 * hook taking them as parameters.
 */

import { describe, expect, it, jest } from 'bun:test';

import type { Chat } from '@mangostudio/shared/chat';
import { en } from '@mangostudio/shared/i18n';
import { act } from '@testing-library/react';

import { onComposerFocusRequest } from '../../../src/features/chat/lib/composer-draft-store';
import { useChatRouteActions } from '../../../src/hooks/use-chat-route-actions';
import { ApiError } from '../../../src/lib/utils';
import { renderHook, screen } from '../../support/harness/render';

function setup(createdId = 'chat-new') {
  // Creation always lands on the local machine — the create body carries no
  // environment field — which is the whole premise of the scoped variant below.
  const createChat = jest.fn(() =>
    Promise.resolve({ id: createdId, environmentId: 'local' } as Chat)
  );
  const updateChat = jest.fn(() => Promise.resolve());
  const deleteChat = jest.fn(() => Promise.resolve());
  const navigate = jest.fn(() => Promise.resolve());
  const addRecentWorkdir = jest.fn();
  const selectChat = jest.fn();
  const chats = {
    selectChat,
    createChat,
    updateChat,
    deleteChat,
  } as unknown as Parameters<typeof useChatRouteActions>[0]['chats'];

  // A pass-through that keeps score, so a test can pin whether a given write
  // happened under the hold or escaped it.
  let holdDepth = 0;
  const holdWorkdirDefault = jest.fn(async <T,>(task: () => Promise<T>): Promise<T> => {
    holdDepth += 1;
    try {
      return await task();
    } finally {
      holdDepth -= 1;
    }
  });
  const holdDepthDuring = (call: jest.Mock, resolvedValue?: unknown) => {
    let observed = -1;
    call.mockImplementation(() => {
      observed = holdDepth;
      return Promise.resolve(resolvedValue);
    });
    return () => observed;
  };

  const { result } = renderHook(() =>
    useChatRouteActions({
      chats,
      navigate: navigate as unknown as Parameters<typeof useChatRouteActions>[0]['navigate'],
      // `jest.fn` erases the generic; the implementation above is the real
      // pass-through shape.
      holdWorkdirDefault: holdWorkdirDefault as <T>(task: () => Promise<T>) => Promise<T>,
      addRecentWorkdir,
    })
  );
  return {
    result,
    createChat,
    updateChat,
    deleteChat,
    selectChat,
    navigate,
    addRecentWorkdir,
    holdWorkdirDefault,
    holdDepthDuring,
  };
}

type Actions = ReturnType<typeof useChatRouteActions>;

/** Runs an action the way its callers do: a rejection would reach nobody. */
async function outcomeOf(action: () => Promise<unknown>): Promise<string> {
  let outcome = 'settled';
  await act(async () => {
    await action().catch((error: unknown) => {
      outcome = `rejected: ${String(error)}`;
    });
  });
  return outcome;
}

describe('a request the hub refuses', () => {
  const refuse = () => Promise.reject(new Error('refused'));

  it('reports a new chat that could not be created, and does not navigate', async () => {
    const { result, createChat, navigate } = setup();
    createChat.mockImplementation(refuse);

    expect(await outcomeOf(() => result.current.handleNewChat())).toBe('settled');
    expect(screen.getByText(en.chat.createFailed)).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('reports a chat that could not be renamed', async () => {
    const { result, updateChat } = setup();
    updateChat.mockImplementation(refuse);

    expect(await outcomeOf(() => result.current.handleRenameChat('chat-1', 'Plans'))).toBe(
      'settled'
    );
    expect(updateChat).toHaveBeenCalledWith('chat-1', { title: 'Plans' });
    expect(screen.getByText(en.chat.renameFailed)).toBeInTheDocument();
  });

  it('reports a model that could not be changed', async () => {
    const { result, updateChat } = setup();
    updateChat.mockImplementation(refuse);

    expect(await outcomeOf(() => result.current.handleChangeChatModel('chat-1', 'gpt-x'))).toBe(
      'settled'
    );
    expect(updateChat).toHaveBeenCalledWith('chat-1', { textModel: 'gpt-x' });
    expect(screen.getByText(en.chat.modelChangeFailed)).toBeInTheDocument();
  });

  it('reports a tool restriction that could not be changed', async () => {
    const { result, updateChat } = setup();
    updateChat.mockImplementation(refuse);

    expect(await outcomeOf(() => result.current.handleChangeToolRestriction('chat-1', true))).toBe(
      'settled'
    );
    expect(updateChat).toHaveBeenCalledWith('chat-1', { restrictToolsToWorkdir: true });
    expect(screen.getByText(en.chat.toolRestrictionChangeFailed)).toBeInTheDocument();
  });

  it.each([
    ['a new chat', 'createChat', (actions: Actions) => actions.handleNewChat()],
    ['a rename', 'updateChat', (actions: Actions) => actions.handleRenameChat('chat-1', 'Plans')],
    ['a model', 'updateChat', (actions: Actions) => actions.handleChangeChatModel('chat-1', 'x')],
    [
      'a tool restriction',
      'updateChat',
      (actions: Actions) => actions.handleChangeToolRestriction('chat-1', true),
    ],
    [
      'a runner for a new chat',
      'updateChat',
      (actions: Actions) =>
        actions.handleNewChatWithRunner({ kind: 'external', targetId: 'codex' }),
    ],
    [
      'a folder for a new chat',
      'updateChat',
      (actions: Actions) => actions.handleNewChatInWorkdir('/srv', 'local'),
    ],
  ] as const)('shows the reason the hub gave for refusing %s', async (_name, request, run) => {
    const reason = 'The folder /srv does not exist on this machine.';
    const mocks = setup();
    const refuseWithReason = () => Promise.reject(new ApiError({ error: reason }));
    if (request === 'createChat') mocks.createChat.mockImplementation(refuseWithReason);
    else mocks.updateChat.mockImplementation(refuseWithReason);

    expect(await outcomeOf(() => run(mocks.result.current))).toBe('settled');
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('reports a chat for a folder that could not be created', async () => {
    const { result, createChat, navigate } = setup();
    createChat.mockImplementation(refuse);

    expect(await outcomeOf(() => result.current.handleNewChatInWorkdir('/srv', 'local'))).toBe(
      'settled'
    );
    expect(screen.getByText(en.chat.newChatWorkdirFailed)).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('handleNewChatWithRunner', () => {
  /**
   * The whole reason this action exists rather than "create, then use the
   * runner selector": the selector persists against the chat that is *currently*
   * selected, and React has not observed the new one when this resolves — so
   * that route would rewrite the runner of the chat the user just left.
   */
  it('writes the runner against the id the creation returned', async () => {
    const { result, createChat, updateChat } = setup('chat-new');

    await act(async () => {
      await result.current.handleNewChatWithRunner({ kind: 'external', targetId: 'codex' });
    });

    expect(createChat).toHaveBeenCalledTimes(1);
    expect(updateChat).toHaveBeenCalledWith('chat-new', {
      runner: { kind: 'external', targetId: 'codex' },
    });
  });

  it('lands on the chat surface once the runner is stored', async () => {
    const { result, updateChat, navigate } = setup();

    await act(async () => {
      await result.current.handleNewChatWithRunner({ kind: 'mangostudio', agentId: 'explore' });
    });

    expect(updateChat).toHaveBeenCalledWith('chat-new', {
      runner: { kind: 'mangostudio', agentId: 'explore' },
    });
    expect(navigate).toHaveBeenCalledWith({ to: '/' });
  });

  /**
   * A vendor is only ever offered because discovery found it on one particular
   * machine. Creation lands on `local`, and nothing server-side rejects a
   * remote vendor on a local chat — so dropping the environment here binds the
   * new chat to an installation it does not have.
   */
  it('binds the new chat to the machine the runner came from', async () => {
    const { result, updateChat, navigate } = setup();

    await act(async () => {
      await result.current.handleNewChatWithRunner(
        { kind: 'external', targetId: 'codex' },
        'env-remote'
      );
    });

    // One write, not two: a runner stored ahead of its machine is a pairing
    // that briefly exists and that a submitted turn would dispatch on.
    expect(updateChat).toHaveBeenCalledTimes(1);
    expect(updateChat).toHaveBeenCalledWith('chat-new', {
      runner: { kind: 'external', targetId: 'codex' },
      environmentId: 'env-remote',
    });
    expect(navigate).toHaveBeenCalledWith({ to: '/' });
  });

  it('leaves the machine alone when the runner was found on the one it starts in', async () => {
    const { result, updateChat } = setup();

    await act(async () => {
      await result.current.handleNewChatWithRunner(
        { kind: 'external', targetId: 'codex' },
        'local'
      );
    });

    expect(updateChat).toHaveBeenCalledTimes(1);
    expect(updateChat).toHaveBeenCalledWith('chat-new', {
      runner: { kind: 'external', targetId: 'codex' },
    });
  });

  /**
   * Creation publishes and selects a local record before the repoint resolves,
   * and the workdir-defaulting effect can observe that intermediate chat —
   * stamping the hub default onto a chat about to be remote, or marking it as
   * defaulted so the repointed chat never gets its picker. Both the creation
   * and the repoint must therefore run inside the hold; navigation happens
   * after it releases.
   */
  it('holds workdir defaulting across the create-and-repoint window', async () => {
    const { result, createChat, updateChat, navigate, holdDepthDuring } = setup('chat-new');
    const depthAtCreate = holdDepthDuring(createChat, { id: 'chat-new', environmentId: 'local' });
    const depthAtRepoint = holdDepthDuring(updateChat);
    const depthAtNavigate = holdDepthDuring(navigate);

    await act(async () => {
      await result.current.handleNewChatWithRunner(
        { kind: 'external', targetId: 'codex' },
        'env-remote'
      );
    });

    expect(depthAtCreate()).toBe(1);
    expect(depthAtRepoint()).toBe(1);
    expect(depthAtNavigate()).toBe(0);
  });

  it('reports the failure and stays put when the chat could not be created', async () => {
    const { result, createChat, updateChat, navigate } = setup();
    createChat.mockImplementation(() => Promise.reject(new Error('offline')));

    await act(async () => {
      await result.current.handleNewChatWithRunner({ kind: 'external', targetId: 'codex' });
    });

    expect(updateChat).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText(en.chat.newChatRunnerFailed)).toBeInTheDocument();
  });

  /**
   * The environment that offered the runner can vanish between opening the
   * palette and running this — `createChat` has already published and selected
   * a local chat by the time that write rejects. Left alone, that chat stays
   * current with no indication anything failed, because the palette discards
   * this promise's rejection (`void item.run()`). Rolled back and reported
   * instead.
   */
  it('rolls back the chat and reports the failure when the runner cannot be bound', async () => {
    const { result, deleteChat, navigate, updateChat } = setup('chat-new');
    updateChat.mockImplementation(() => Promise.reject(new Error('gone')));

    await act(async () => {
      await result.current.handleNewChatWithRunner(
        { kind: 'external', targetId: 'codex' },
        'env-remote'
      );
    });

    expect(deleteChat).toHaveBeenCalledWith('chat-new');
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText(/could not start the chat/i)).toBeTruthy();
  });
});

describe('handleNewChatInWorkdir', () => {
  it('points the new chat at the folder and remembers it', async () => {
    const { result, createChat, updateChat, addRecentWorkdir, navigate } = setup('chat-new');

    await act(async () => {
      await result.current.handleNewChatInWorkdir('/srv/projects/mango', 'local');
    });

    expect(createChat).toHaveBeenCalledTimes(1);
    expect(updateChat).toHaveBeenCalledWith('chat-new', { workdir: '/srv/projects/mango' });
    expect(addRecentWorkdir).toHaveBeenCalledWith('/srv/projects/mango');
    expect(navigate).toHaveBeenCalledWith({ to: '/' });
  });

  /**
   * A workspace tile can represent a folder on any environment. Creation
   * lands on `local`, and nothing server-side rejects a remote folder on a
   * local chat — so dropping the environment here binds the folder to a
   * machine that may not even have it.
   */
  it('binds the new chat to the folder’s machine', async () => {
    const { result, updateChat, addRecentWorkdir, navigate } = setup('chat-new');

    await act(async () => {
      await result.current.handleNewChatInWorkdir('/srv/projects/mango', 'env-remote');
    });

    // One write, not two: a folder stored ahead of its machine is a pairing
    // that briefly exists and that a submitted turn would dispatch on.
    expect(updateChat).toHaveBeenCalledTimes(1);
    expect(updateChat).toHaveBeenCalledWith('chat-new', {
      workdir: '/srv/projects/mango',
      environmentId: 'env-remote',
    });
    // The picker only browses the hub's own filesystem, so a remote folder
    // never becomes a local recent.
    expect(addRecentWorkdir).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ to: '/' });
  });

  it('leaves the machine alone when the folder is on the one it starts in', async () => {
    const { result, updateChat } = setup('chat-new');

    await act(async () => {
      await result.current.handleNewChatInWorkdir('/srv/projects/mango', 'local');
    });

    expect(updateChat).toHaveBeenCalledTimes(1);
    expect(updateChat).toHaveBeenCalledWith('chat-new', { workdir: '/srv/projects/mango' });
  });

  /**
   * Creation publishes a chat with no folder before the repoint lands, and the
   * defaulting effect can observe it. Acting on that intermediate record either
   * stamps the configured default folder onto a chat that is about to point
   * somewhere else, or marks the id as defaulted so the repointed one never
   * gets its picker.
   */
  it('holds workdir defaulting across the create-and-repoint window', async () => {
    const { result, createChat, updateChat, navigate, holdDepthDuring } = setup('chat-new');
    const depthAtCreate = holdDepthDuring(createChat, { id: 'chat-new', environmentId: 'local' });
    const depthAtRepoint = holdDepthDuring(updateChat);
    const depthAtNavigate = holdDepthDuring(navigate);

    await act(async () => {
      await result.current.handleNewChatInWorkdir('/srv/projects/mango', 'local');
    });

    expect(depthAtCreate()).toBe(1);
    expect(depthAtRepoint()).toBe(1);
    expect(depthAtNavigate()).toBe(0);
  });

  it('rolls back the chat and reports the failure when the folder cannot be bound', async () => {
    const { result, deleteChat, addRecentWorkdir, navigate, updateChat } = setup('chat-new');
    updateChat.mockImplementation(() => Promise.reject(new Error('gone')));

    await act(async () => {
      await result.current.handleNewChatInWorkdir('/srv/projects/mango', 'local');
    });

    expect(deleteChat).toHaveBeenCalledWith('chat-new');
    // Nothing was opened there, so nothing about the folder became recent.
    expect(addRecentWorkdir).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText(/could not start the chat/i)).toBeTruthy();
  });
});

describe('choosing a chat', () => {
  async function chooseThenCountFocusRequests(activation?: { byKeyboard: boolean }) {
    const { result, selectChat } = setup();
    let requests = 0;
    const stop = onComposerFocusRequest(() => {
      requests += 1;
      return true;
    });
    await act(async () => {
      result.current.handleSelectChat('chat-1', activation);
      await Promise.resolve();
    });
    stop();
    expect(selectChat).toHaveBeenCalledWith('chat-1');
    return requests;
  }

  /** A touch screen, which the composer must not raise a keyboard on. */
  function withTouchPointer<T>(run: () => Promise<T>): Promise<T> {
    const real = window.matchMedia;
    window.matchMedia = (query) =>
      query === '(pointer: coarse)'
        ? ({ matches: true } as MediaQueryList)
        : real.call(window, query);
    return run().finally(() => {
      window.matchMedia = real;
    });
  }

  it('leads to the message box when chosen by keyboard', async () => {
    const requests = await chooseThenCountFocusRequests({ byKeyboard: true });

    expect(requests, `expected composer focus requests: 1 | received: ${requests}`).toBe(1);
  });

  it('leaves the focus where it is after a pointer, or a caller that did not say', async () => {
    expect(await chooseThenCountFocusRequests({ byKeyboard: false })).toBe(0);
    expect(await chooseThenCountFocusRequests()).toBe(0);
  });

  it('keeps the keyboard of a touch screen closed', async () => {
    const requests = await withTouchPointer(() =>
      chooseThenCountFocusRequests({ byKeyboard: true })
    );

    expect(requests, `expected composer focus requests: 0 | received: ${requests}`).toBe(0);
  });
});
