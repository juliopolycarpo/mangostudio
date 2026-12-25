import type { Message } from '@mangostudio/shared/chat';

import type { MessagesCache } from '../transcript-pages';

/**
 * The rows of a send the hub refused before it stored anything, by chat.
 *
 * The question and its refusal card exist only in this tab, so every read of the
 * transcript puts them back after the rows the hub has.
 */
const refusedSends = new Map<string, readonly Message[]>();

/** Keeps `rows` on screen through later reads, until {@link forgetRefusedSend}. */
export function keepRefusedSend(chatId: string, rows: readonly Message[]): void {
  refusedSends.set(chatId, rows);
}

/** Called when the chat's next send starts: a card never outlives the turn that follows it. */
export function forgetRefusedSend(chatId: string): void {
  refusedSends.delete(chatId);
}

/**
 * Adds the refused rows of `chatId` to the end of the newest page of what was just read.
 *
 * @example
 * return withRefusedSend(chatId, await catchUpNewestPages(current, fetchPage));
 */
export function withRefusedSend(chatId: string, transcript: MessagesCache): MessagesCache {
  const rows = refusedSends.get(chatId);
  const newestPage = transcript.pages[0];
  if (!rows || !newestPage) return transcript;
  const held = new Set(transcript.pages.flatMap((page) => page.messages.map((row) => row.id)));
  const missing = rows.filter((row) => !held.has(row.id));
  if (missing.length === 0) return transcript;
  return {
    ...transcript,
    pages: [
      { ...newestPage, messages: [...newestPage.messages, ...missing] },
      ...transcript.pages.slice(1),
    ],
  };
}
