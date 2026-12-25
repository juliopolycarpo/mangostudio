import type { Message } from '@mangostudio/shared/chat';

import { flattenTranscript, type MessagesCache } from '../transcript-pages';

const REFUSED_ID_PREFIX = 'refused-';

/**
 * The question and refusal card of a send the hub refused before it stored anything, by chat.
 *
 * They exist only in this tab, so every read of the transcript puts them back.
 */
const refusedSends = new Map<string, readonly Message[]>();

/**
 * True for a row of a refused send: the hub does not have it. It is on screen, but
 * whatever asks what the chat holds (its turns, its newest reply) skips it.
 */
export function isRefusedRow(row: Pick<Message, 'id'>): boolean {
  return row.id.startsWith(REFUSED_ID_PREFIX);
}

/** The transcript as the hub has it, without the rows of a refused send. */
export function withoutRefusedRows(transcript: MessagesCache): MessagesCache {
  return {
    ...transcript,
    pages: transcript.pages.map((page) => ({
      ...page,
      messages: page.messages.filter((row) => !isRefusedRow(row)),
    })),
  };
}

/**
 * Marks the rows `sentIds` as refused and keeps them through later reads, until
 * {@link forgetRefusedSend}.
 *
 * @example
 * queryClient.setQueryData(key, keepRefusedSend(chatId, transcript, [questionId, replyId]));
 */
export function keepRefusedSend(
  chatId: string,
  transcript: MessagesCache,
  sentIds: readonly string[]
): MessagesCache {
  const isSent = (row: Message) => sentIds.includes(row.id);
  const stored = {
    ...transcript,
    pages: transcript.pages.map((page) => ({
      ...page,
      messages: page.messages.filter((row) => !isSent(row)),
    })),
  };
  // A browser clock behind the hub's must not place the refusal above what was already said.
  const lastSaid = flattenTranscript(withoutRefusedRows(stored)).at(-1)?.timestamp ?? 0;
  const rows = flattenTranscript(transcript)
    .filter(isSent)
    .map((row) => ({
      ...row,
      id: `${REFUSED_ID_PREFIX}${row.id}`,
      timestamp: Math.max(row.timestamp, lastSaid),
    }));
  refusedSends.set(chatId, rows);
  return withRefusedSend(chatId, stored);
}

/** Called when the chat's next send starts: a card never outlives the turn that follows it. */
export function forgetRefusedSend(chatId: string): void {
  refusedSends.delete(chatId);
}

/**
 * Puts the refused rows of `chatId` where they belong by time: after what was said
 * before the send, and before the turns that followed it.
 *
 * @example
 * return withRefusedSend(chatId, await catchUpNewestPages(current, fetchPage));
 */
export function withRefusedSend(chatId: string, transcript: MessagesCache): MessagesCache {
  const stored = withoutRefusedRows(transcript);
  const refused = refusedSends.get(chatId);
  if (!refused?.length || stored.pages.length === 0) return stored;
  const { timestamp } = refused[0];
  // Newest page first: the refusal follows the newest row that is not newer than it.
  const found = stored.pages.findIndex((page) =>
    page.messages.some((row) => row.timestamp <= timestamp)
  );
  const target = found === -1 ? stored.pages.length - 1 : found;
  return {
    ...stored,
    pages: stored.pages.map((page, index) => {
      if (index !== target) return page;
      const isNewer = (row: Message) => row.timestamp > timestamp;
      const earlier = page.messages.filter((row) => !isNewer(row));
      return { ...page, messages: [...earlier, ...refused, ...page.messages.filter(isNewer)] };
    }),
  };
}
