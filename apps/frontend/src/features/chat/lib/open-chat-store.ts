/**
 * The chat open in this tab, so a reload shows it again instead of the newest one.
 *
 * `sessionStorage`: each tab keeps its own, a new tab starts on the newest chat,
 * and `lib/tab-account.ts` empties it before another account's page reads it.
 * Every access is guarded, so a browser without storage keeps the newest chat.
 */

import { readBrowserStorage, writeBrowserStorage } from '@/lib/browser-storage';

const OPEN_CHAT_KEY = 'mangostudio:open-chat';

/** The chat this tab had open, which may since have been deleted. */
export function readOpenChat(): string | null {
  return readBrowserStorage('sessionStorage', OPEN_CHAT_KEY);
}

export function storeOpenChat(chatId: string | null): void {
  writeBrowserStorage('sessionStorage', OPEN_CHAT_KEY, chatId || null);
}
