import type { Message } from '@mangostudio/shared/chat';

import { flattenTranscript, type MessagesCache } from '../transcript-pages';
import { withdrawAttachmentsFromComposer, withdrawFromComposer } from './composer-draft-store';

const REFUSED_ID_PREFIX = 'refused-';

/**
 * The question and refusal card of a send the hub refused before it stored anything, by chat.
 *
 * They exist only in this tab, so every read of the transcript puts them back.
 */
const refusedSends = new Map<string, RefusedSend>();

interface RefusedSend {
  readonly rows: readonly Message[];
  /** The newest row the hub had stored before this send; undefined in a chat without any. */
  readonly lastStoredId: string | undefined;
  /** The connection was lost before the hub said whether it took the message. */
  readonly isUnconfirmed: boolean;
}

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
  sentIds: readonly string[],
  isUnconfirmed = false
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
  const lastStored = flattenTranscript(withoutRefusedRows(stored)).at(-1);
  const lastSaid = lastStored?.timestamp ?? 0;
  const rows = flattenTranscript(transcript)
    .filter(isSent)
    .map((row) => ({
      ...row,
      id: `${REFUSED_ID_PREFIX}${row.id}`,
      timestamp: Math.max(row.timestamp, lastSaid),
    }));
  refusedSends.set(chatId, { rows, lastStoredId: lastStored?.id, isUnconfirmed });
  return withRefusedSend(chatId, stored);
}

/** Called when the chat's next send starts: a card never outlives the turn that follows it. */
export function forgetRefusedSend(chatId: string): void {
  refusedSends.delete(chatId);
}

/** The hub's row for the question of `send`: one after what was there before it. */
function findStoredQuestion(send: RefusedSend, stored: MessagesCache): Message | undefined {
  const question = send.rows.find((row) => row.role === 'user');
  const rows = flattenTranscript(stored);
  const before = rows.findIndex((row) => row.id === send.lastStoredId);
  // Without the row to count from, an older question with the same words would match.
  if (!question || (send.lastStoredId !== undefined && before === -1)) return undefined;
  return rows
    .slice(before + 1)
    .find((row) => row.role === 'user' && row.text.trim() === question.text.trim());
}

/**
 * Puts the refused rows of `chatId` where they belong by time: after what was said
 * before the send, and before the turns that followed it. An unconfirmed send the hub
 * turns out to have is forgotten instead, and its text and files leave the composer.
 *
 * @example
 * return withRefusedSend(chatId, await catchUpNewestPages(current, fetchPage));
 */
export function withRefusedSend(chatId: string, transcript: MessagesCache): MessagesCache {
  const stored = withoutRefusedRows(transcript);
  const send = refusedSends.get(chatId);
  if (!send?.rows.length || stored.pages.length === 0) return stored;
  const refused = send.rows;
  const storedQuestion = send.isUnconfirmed ? findStoredQuestion(send, stored) : undefined;
  if (storedQuestion) {
    refusedSends.delete(chatId);
    for (const row of refused) if (row.role === 'user') withdrawFromComposer(chatId, row.text);
    // Also when the text was edited and stays: no other message can carry these files.
    withdrawAttachmentsFromComposer((storedQuestion.attachments ?? []).map(({ id }) => id));
    return stored;
  }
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
