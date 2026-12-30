import { afterEach, describe, expect, it } from 'bun:test';

import type { ChatAttachment, Message } from '@mangostudio/shared/chat';

import {
  getComposerDraft,
  onAttachmentsWithdrawn,
  setComposerDraft,
} from '@/features/chat/lib/composer-draft-store';
import {
  forgetRefusedSend,
  isRefusedRow,
  keepRefusedSend,
  withoutRefusedRows,
  withRefusedSend,
} from '@/features/chat/lib/refused-sends';
import { flattenTranscript, type MessagesCache } from '@/features/chat/transcript-pages';

const CHAT_ID = 'chat-1';

function row(id: string, timestamp: number): Message {
  return { id, chatId: CHAT_ID, role: 'user', text: id, timestamp };
}

/** A transcript of these pages, newest first. */
function transcript(...pages: Message[][]): MessagesCache {
  return {
    pages: pages.map((messages) => ({ messages, nextCursor: null })),
    pageParams: pages.map(() => null),
  };
}

const idsByPage = (cache: MessagesCache) =>
  cache.pages.map((page) => page.messages.map((message) => message.id));

/** Refuses a send made at `timestamp` on top of `stored`. */
function refuse(timestamp: number, ...stored: Message[]): MessagesCache {
  const sent = [row('question', timestamp), row('card', timestamp)];
  return keepRefusedSend(CHAT_ID, transcript([...stored, ...sent]), ['question', 'card']);
}

afterEach(() => forgetRefusedSend(CHAT_ID));

describe('keepRefusedSend', () => {
  it('marks the rows of the send and leaves the others as they are', () => {
    const rows = flattenTranscript(refuse(5, row('a', 1)));

    expect(rows.map(isRefusedRow)).toEqual([false, true, true]);
    expect(rows.map((message) => message.text)).toEqual(['a', 'question', 'card']);
  });

  it('keeps the refusal last when the browser clock is behind the hub', () => {
    expect(idsByPage(refuse(5, row('a', 1), row('b', 900)))).toEqual([
      ['a', 'b', 'refused-question', 'refused-card'],
    ]);
  });
});

describe('withRefusedSend', () => {
  it('puts the refusal between what was said before it and after it', () => {
    refuse(5, row('a', 1));

    const next = withRefusedSend(CHAT_ID, transcript([row('a', 1), row('b', 9)]));

    expect(idsByPage(next)).toEqual([['a', 'refused-question', 'refused-card', 'b']]);
  });

  it('finds the place in an older page, and moves the rows there rather than repeat them', () => {
    const shown = refuse(5, row('a', 1));

    const next = withRefusedSend(CHAT_ID, {
      ...transcript([...flattenTranscript(shown), row('b', 9)], [row('z', 0)]),
    });
    const older = withRefusedSend(CHAT_ID, transcript([row('b', 9)], [row('a', 1)]));

    expect(idsByPage(next)).toEqual([['a', 'refused-question', 'refused-card', 'b'], ['z']]);
    expect(idsByPage(older)).toEqual([['b'], ['a', 'refused-question', 'refused-card']]);
  });

  it('puts the refusal first when every row is newer', () => {
    refuse(5);

    const next = withRefusedSend(CHAT_ID, transcript([row('b', 9)]));

    expect(idsByPage(next)).toEqual([['refused-question', 'refused-card', 'b']]);
  });

  it('drops the rows once the refusal is forgotten', () => {
    const shown = refuse(5, row('a', 1));
    forgetRefusedSend(CHAT_ID);

    expect(idsByPage(withRefusedSend(CHAT_ID, shown))).toEqual([['a']]);
  });
});

describe('a send nobody confirmed', () => {
  function lose(...stored: Message[]): void {
    const sent = [row('question', 5), row('card', 5)];
    keepRefusedSend(CHAT_ID, transcript([...stored, ...sent]), ['question', 'card'], true);
    setComposerDraft(CHAT_ID, 'question');
  }
  const asked = (id: string, timestamp: number) => ({ ...row(id, timestamp), text: 'question' });

  it('gives way to the row the hub stored for it, and leaves the composer', () => {
    lose(row('a', 1));

    const next = withRefusedSend(CHAT_ID, transcript([row('a', 1), asked('b', 9)]));

    expect(idsByPage(next)).toEqual([['a', 'b']]);
    expect(getComposerDraft(CHAT_ID)).toBe('');
  });

  it('is not taken for an older question with the same words', () => {
    lose(row('a', 1));

    const next = withRefusedSend(CHAT_ID, transcript([row('a', 1)], [asked('z', 0)]));

    expect(idsByPage(next)).toEqual([['a', 'refused-question', 'refused-card'], ['z']]);
    expect(getComposerDraft(CHAT_ID)).toBe('question');
  });

  it('keeps a draft the person changed', () => {
    lose(row('a', 1));
    setComposerDraft(CHAT_ID, 'a better question');

    withRefusedSend(CHAT_ID, transcript([row('a', 1), asked('b', 9)]));

    expect(getComposerDraft(CHAT_ID)).toBe('a better question');
  });

  it('takes back exactly the files of the stored row, also from an edited draft', () => {
    const file = (id: string): ChatAttachment => ({
      id,
      chatId: CHAT_ID,
      originalName: `${id}.png`,
      mimeType: 'image/png',
      sizeBytes: 1,
      kind: 'image',
      url: `/uploads/${id}.png`,
      createdAt: 1,
    });
    const withdrawn: string[] = [];
    const stop = onAttachmentsWithdrawn((ids) => withdrawn.push(...ids));
    lose(row('a', 1));
    setComposerDraft(CHAT_ID, 'a better question');

    withRefusedSend(CHAT_ID, transcript([{ ...row('a', 1), attachments: [file('older')] }]));
    expect(withdrawn).toEqual([]);

    const stored = { ...asked('b', 9), attachments: [file('sent-1'), file('sent-2')] };
    withRefusedSend(CHAT_ID, transcript([row('a', 1), stored]));
    stop();
    expect(withdrawn).toEqual(['sent-1', 'sent-2']);
  });
});

describe('withoutRefusedRows', () => {
  it('leaves only the rows the hub has', () => {
    expect(idsByPage(withoutRefusedRows(refuse(5, row('a', 1))))).toEqual([['a']]);
  });
});
