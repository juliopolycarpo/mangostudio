import type { ChatRunnerConfiguration } from '@mangostudio/shared/chat';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import type { useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';

import { useToast } from '@/components/ui/Toast';
import type { useChats } from '@/features/chat/hooks/use-chats';
import { requestComposerFocus } from '@/features/chat/lib/composer-draft-store';
import { useI18n } from '@/hooks/use-i18n';
import { type Activation, hasTouchPointer } from '@/lib/keyboard';
import { resolveApiErrorMessage } from '@/lib/utils';

export type AppPage =
  'home' | 'chat' | 'environments' | 'gallery' | 'settings' | 'studio' | 'terminal';

interface UseChatRouteActionsParams {
  readonly chats: ReturnType<typeof useChats>;
  readonly navigate: ReturnType<typeof useNavigate>;
  /**
   * Suspends the workdir-defaulting effect while `task` runs; see
   * `handleNewChatWithRunner` for why creation cannot go unheld.
   */
  readonly holdWorkdirDefault: <T>(task: () => Promise<T>) => Promise<T>;
  /** Moves a folder to the front of the picker's recent list. */
  readonly addRecentWorkdir: (workdir: string) => void;
}

export function useChatRouteActions({
  chats,
  navigate,
  holdWorkdirDefault,
  addRecentWorkdir,
}: UseChatRouteActionsParams) {
  const { t } = useI18n();
  const { toast } = useToast();

  // The four below report their own failure: every caller fires them from a click
  // or a chord and drops the promise.
  const handleNewChat = useCallback(async () => {
    try {
      await chats.createChat();
    } catch (error) {
      toast(resolveApiErrorMessage(error, t.chat.createFailed), 'error');
      return;
    }
    await navigate({ to: '/' });
  }, [chats, navigate, t, toast]);

  const handleRenameChat = useCallback(
    async (chatId: string, title: string) => {
      try {
        await chats.updateChat(chatId, { title });
      } catch (error) {
        toast(resolveApiErrorMessage(error, t.chat.renameFailed), 'error');
      }
    },
    [chats, t, toast]
  );

  const handleChangeChatModel = useCallback(
    async (chatId: string, textModel: string) => {
      try {
        await chats.updateChat(chatId, { textModel });
      } catch (error) {
        toast(resolveApiErrorMessage(error, t.chat.modelChangeFailed), 'error');
      }
    },
    [chats, t, toast]
  );

  /** Null takes the chat's own answer back, so the workspace setting applies. */
  const handleChangeToolRestriction = useCallback(
    async (chatId: string, restrictToolsToWorkdir: boolean | null) => {
      try {
        await chats.updateChat(chatId, { restrictToolsToWorkdir });
      } catch (error) {
        toast(resolveApiErrorMessage(error, t.chat.toolRestrictionChangeFailed), 'error');
      }
    },
    [chats, t, toast]
  );

  /**
   * A chat that starts on a chosen runner, on the machine that runner came from.
   *
   * The runner is written against the id `createChat` just returned, never
   * through the selector: that one persists against whatever chat is
   * *currently* selected, and React has not observed the new one yet when this
   * resolves — so routing it that way would rewrite the runner of the chat the
   * user just left.
   *
   * `environmentId` is not decoration. Creation always lands on `local` — the
   * create body has no machine field — while an external runner is only ever
   * offered because discovery found it on some *particular* environment. Left
   * unsaid, a vendor found on a remote box would be bound to a local chat that
   * has no such installation, and nothing server-side rejects that pairing.
   * Omit it for a runner that is machine-independent, which is every
   * MangoStudio agent profile.
   *
   * The whole sequence runs under `holdWorkdirDefault` because creation
   * publishes and selects a *local* record before the repoint resolves, and
   * the workdir-defaulting effect can observe that intermediate chat. Acting
   * on it either sends the hub's default path to a chat that is about to be
   * remote — silently the wrong project when a same-named directory exists
   * over there — or marks the id as defaulted so the repointed chat never
   * gets its picker. The hold releases once the repoint has landed in the
   * cache, so the effect's first look at the chat sees its final machine.
   *
   * The repoint can fail on its own — the environment discovery found the
   * runner on can vanish between opening the palette and running this. The
   * caller (`void item.run()` in the palette) discards that rejection, so a
   * bare throw here would leave an orphaned local chat selected with no
   * indication anything went wrong. Rolled back and reported instead, still
   * inside the hold so the defaulting effect never sees the doomed chat.
   */
  const handleNewChatWithRunner = useCallback(
    async (runner: ChatRunnerConfiguration, environmentId?: string) => {
      let failure: unknown;
      const bound = await holdWorkdirDefault(async () => {
        const chat = await chats.createChat();
        try {
          if (environmentId !== undefined && environmentId !== chat.environmentId) {
            await chats.updateChat(chat.id, { runner, environmentId });
          } else {
            await chats.updateChat(chat.id, { runner });
          }
          return true;
        } catch (error) {
          failure = error;
          await chats.deleteChat(chat.id);
          return false;
        }
        // Creating the chat, or taking it back, can be refused as well.
      }).catch((error: unknown) => {
        failure ??= error;
        return false;
      });
      if (!bound) {
        toast(resolveApiErrorMessage(failure, t.chat.newChatRunnerFailed), 'error');
        return;
      }
      await navigate({ to: '/' });
    },
    [chats, holdWorkdirDefault, navigate, t, toast]
  );

  /**
   * A chat that starts in a folder somebody picked off the dashboard.
   *
   * Held for the same reason `handleNewChatWithRunner` is: creation publishes
   * and selects a record with no workdir before the repoint lands, and the
   * defaulting effect can observe that intermediate chat. Acting on it stamps
   * the configured default folder onto a chat that is one request away from
   * pointing somewhere else, or marks the id as defaulted so the repointed chat
   * never gets its picker. The hold releases once the workdir is in the cache.
   *
   * Rolled back and reported on failure, again like the runner path: the caller
   * fires this from a click handler and discards the rejection, so a bare throw
   * would leave an orphaned chat selected with nothing on screen saying why.
   *
   * `environmentId` is the folder's machine, not decoration: creation always
   * lands on `local`, and a workspace tile can represent a folder on any
   * environment. Left unsaid, "new chat here" on a remote tile would bind the
   * folder to the local machine instead of the one it actually lives on.
   *
   * Returns the new chat's id, or null when the binding failed and the chat was
   * rolled back. Callers that only wanted the navigation ignore it; the GitHub
   * panel's "start a chat from this issue" needs it, because seeding a composer
   * draft means naming the conversation the draft belongs to.
   *
   * // Usage: handleNewChatInWorkdir('/srv/projects/mango', 'local')
   */
  const handleNewChatInWorkdir = useCallback(
    async (workdir: string, environmentId: string): Promise<string | null> => {
      let failure: unknown;
      const boundChatId = await holdWorkdirDefault(async () => {
        const chat = await chats.createChat();
        try {
          if (environmentId !== chat.environmentId) {
            await chats.updateChat(chat.id, { workdir, environmentId });
          } else {
            await chats.updateChat(chat.id, { workdir });
          }
          return chat.id;
        } catch (error) {
          failure = error;
          await chats.deleteChat(chat.id);
          return null;
        }
        // Creating the chat, or taking it back, can be refused as well.
      }).catch((error: unknown) => {
        failure ??= error;
        return null;
      });
      if (!boundChatId) {
        toast(resolveApiErrorMessage(failure, t.chat.newChatWorkdirFailed), 'error');
        return null;
      }
      // The picker only ever browses the hub's own filesystem, so a folder on
      // another machine has no business in its recent list.
      if (environmentId === LOCAL_ENVIRONMENT_ID) addRecentWorkdir(workdir);
      await navigate({ to: '/' });
      return boundChatId;
    },
    [addRecentWorkdir, chats, holdWorkdirDefault, navigate, t, toast]
  );

  const handleSelectChat = useCallback(
    (chatId: string, activation?: Activation) => {
      chats.selectChat(chatId);
      const arrived = navigate({ to: '/' });
      // Typing is what comes next, so a chat chosen by keyboard leads to the message box,
      // asked for once a drawer that closes with the choice has given its focus back. A
      // pointer keeps its place, and a touch screen its keyboard closed.
      if (activation?.byKeyboard && !hasTouchPointer()) void arrived.then(requestComposerFocus);
    },
    [chats, navigate]
  );

  const handleNavigate = useCallback(
    (page: AppPage) => {
      const routes = {
        home: '/home',
        chat: '/',
        environments: '/environments',
        gallery: '/gallery',
        settings: '/settings',
        studio: '/studio',
        // No nav entry points here (the page is reached by its URL), but the map
        // is exhaustive over `AppPage`, so the destination still has to be named.
        terminal: '/terminal',
      } as const;
      void navigate({ to: routes[page] });
    },
    [navigate]
  );

  return {
    handleNewChat,
    handleRenameChat,
    handleChangeChatModel,
    handleChangeToolRestriction,
    handleNewChatWithRunner,
    handleNewChatInWorkdir,
    handleSelectChat,
    handleNavigate,
  };
}
