/**
 * Where the chat list's signal may come from.
 *
 * `chats.updatedAt` orders the chat list, so whoever moves it owes every other
 * tab a `chats` frame. That used to be a convention each writer remembered; now
 * the code that writes the column sends the frame, and this test keeps it so.
 * It walks the real source tree, like `runtime-module-allow-list.test.ts`,
 * because a fifth writer added later fails here instead of passing review
 * silently.
 *
 * Three rules:
 *
 * 1. Only `conversation-persistence.ts` writes `chats.updatedAt` after creation,
 *    and it announces from the same file (`updateChatAfterTurn`, and
 *    `persistImageTurn` after its commit). Behavior of each path is pinned by
 *    `conversation-persistence-chat-list-signal.test.ts`.
 * 2. Only ten files may publish a `chats` frame: that persistence point (which
 *    also announces a turn's start), the turn resume (another start), the
 *    tool-call retry (its start and its end, neither of which moves `updatedAt`), the
 *    revert of a turn's files (what a tab offers to revert changed), a stored
 *    steer (new text in the transcript), the
 *    chat create use case (a new row, no `updatedAt` move), the chat update
 *    use case (list-visible fields that do not touch `updatedAt`), and the chat
 *    delete use case (a row that is gone, no `updatedAt` move), and the runner
 *    fork route and the terminal-session adoption (both new rows). A caller of the
 *    persistence point that also publishes would send two frames.
 * 3. Whoever creates a chat row announces it: a file that imports the
 *    repository's `createChat` publishes too, or reaches the persistence point
 *    that does.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const API_SRC = resolve(import.meta.dir, '../../../../src');

const PERSISTENCE_POINT = 'modules/generation/infrastructure/conversation-persistence.ts';
const PUBLISHER_DEFINITION = 'services/realtime/chat-list-invalidation.ts';

const ALLOWED_PUBLISHERS: ReadonlySet<string> = new Set([
  PERSISTENCE_POINT,
  'modules/generation/application/turn-recovery.ts',
  'modules/generation/application/tool-call-retry.ts',
  'modules/file-checkpoints/application/revert-message-checkpoints.ts',
  'modules/external-agents/application/external-turn-controller.ts',
  'modules/chats/application/create-chat.ts',
  'modules/chats/application/update-chat.ts',
  'modules/chats/application/delete-chat.ts',
  'modules/external-agents/application/external-native-sessions.ts',
  'modules/external-agents/http/external-agent-turn-routes.ts',
]);

/** Writes the summary into the new chat through `updateChatAfterTurn`, which announces it. */
const CREATES_THEN_PERSISTS = 'modules/chats/application/context-compaction.ts';

const CREATE_CHAT_IMPORT =
  /import\s*\{[^}]*\bcreateChat\b[^}]*\}\s*from\s*'[^']*\/chat-repository'/;

/** `updateTable('chats')` followed, before the statement ends, by a `.set({ ... updatedAt ... })`. */
const CHATS_UPDATED_AT_WRITE = /updateTable\(\s*'chats'\s*\)\s*\.set\(\s*\{[^}]*\bupdatedAt\b/;

const PUBLISH_CALL = /\bpublishChatListInvalidation\s*\(/;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.ts') || entry.endsWith('.tsx'))
    .map((entry) => join(directory, entry))
    .filter((path) => statSync(path).isFile());
}

/** Source with comment lines dropped, so prose naming a call is not a call. */
function codeOnly(path: string): string {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart();
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'));
    })
    .join('\n');
}

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles(API_SRC)
    .filter((path) => pattern.test(codeOnly(path)))
    .map((path) => relative(API_SRC, path).replaceAll('\\', '/'))
    .sort();
}

describe('chat list signal boundary', () => {
  it('lets only the persistence point write chats.updatedAt', () => {
    const writers = filesMatching(CHATS_UPDATED_AT_WRITE);

    expect(
      writers,
      `(chats.updatedAt writers): expected only ${PERSISTENCE_POINT} | received: ${writers.join(', ')}. Route the write through updateChatAfterTurn so the chats frame goes out with it.`
    ).toEqual([PERSISTENCE_POINT]);
  });

  it('lets only the persistence point, the turn resume, the tool-call retry, the file revert, the steer, the runner fork, the session adoption and the chat create, update and delete use cases publish a chats frame', () => {
    const publishers = filesMatching(PUBLISH_CALL).filter((file) => file !== PUBLISHER_DEFINITION);
    const unexpected = publishers.filter((file) => !ALLOWED_PUBLISHERS.has(file));

    expect(
      unexpected,
      `(publishChatListInvalidation callers): expected a subset of ${[...ALLOWED_PUBLISHERS].join(', ')} | received: ${unexpected.join(', ')}. A caller of updateChatAfterTurn must not publish as well, or the tab gets two frames.`
    ).toEqual([]);
    expect(publishers, 'the persistence point must publish').toContain(PERSISTENCE_POINT);
  });

  it('makes every creator of a chat row announce it', () => {
    const publishers = new Set(filesMatching(PUBLISH_CALL));
    const creators = filesMatching(CREATE_CHAT_IMPORT);
    const silent = creators.filter(
      (file) => !publishers.has(file) && file !== CREATES_THEN_PERSISTS
    );

    expect(creators, 'the scan must see the create use case').toContain(
      'modules/chats/application/create-chat.ts'
    );
    expect(
      silent,
      `(createChat callers): expected each to call publishChatListInvalidation after its write commits | received without it: ${silent.join(', ')}`
    ).toEqual([]);
  });

  it('detects a chats.updatedAt write the scan is meant to forbid', () => {
    // Guards the pattern itself: a regex that silently stops matching would pass
    // both rules above on any tree.
    const offending = `await db
      .updateTable('chats')
      .set({ updatedAt: input.timestamp })
      .where('id', '=', input.chatId)
      .execute();`;
    const benign = `await db.updateTable('chats').set({ lastProviderState: null }).execute();`;

    expect(CHATS_UPDATED_AT_WRITE.test(offending)).toBe(true);
    expect(CHATS_UPDATED_AT_WRITE.test(benign)).toBe(false);
  });
});
