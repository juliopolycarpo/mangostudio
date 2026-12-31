/**
 * End-to-end coverage for the per-message file checkpoint manifest: builtin
 * mutations snapshot themselves, and reverting a message replays those rows
 * backwards to restore the pre-turn filesystem state.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RemoteError } from '@mangostudio/protocol';
import { PathAccessError } from '@mangostudio/shared/runtime-contract';
import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import { getConfig } from '../../../../src/lib/config';
import { deleteChatUseCase } from '../../../../src/modules/chats/application/delete-chat';
import { listChatFileCheckpointSummaries } from '../../../../src/modules/file-checkpoints/application/list-chat-checkpoints';
import {
  FileCheckpointConflictError,
  revertMessageFileCheckpoints,
} from '../../../../src/modules/file-checkpoints/application/revert-message-checkpoints';
import {
  checkpointBlobSize,
  hashCheckpointBytes,
  readCheckpointBlob,
} from '../../../../src/modules/file-checkpoints/infrastructure/checkpoint-blob-store';
import {
  listActiveCheckpointsForMessage,
  markCheckpointsReverted,
} from '../../../../src/modules/file-checkpoints/infrastructure/checkpoint-repository';
import { executeApplyPatch } from '../../../../src/services/tools/builtin/apply-patch';
import { executeCreateFile } from '../../../../src/services/tools/builtin/create-file';
import { executeDeleteFile } from '../../../../src/services/tools/builtin/delete-file';
import { executeEditFile } from '../../../../src/services/tools/builtin/edit-file';
import { executeMoveFile } from '../../../../src/services/tools/builtin/move-file';
import { executeReadFile } from '../../../../src/services/tools/builtin/read-file';
import { executeWriteFile } from '../../../../src/services/tools/builtin/write-file';
import type { ToolContext } from '../../../../src/services/tools/types';
import { insertCheckpointTurn } from '../../../support/checkpoint-turn';
import { type ChatFixture, type UserFixture } from '../../../support/factories';
import { insertUserWithLocalRuntime } from '../../../support/fixtures/local-runtime-user';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { writeAndReadFile } from '../../../support/seed-read-file';

let tempDir: string;
let outsideDir: string;
let chat: ChatFixture;
let messageId: string;
let turnContext: () => ToolContext;

// One user, and one Local runtime connection, for the whole file — the
// helper's doc comment carries the rationale.
let user: UserFixture;

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

beforeEach(async () => {
  outsideDir = mkdtempSync(join(tmpdir(), 'file-checkpoints-outside-'));
  ({ tempDir, chat, messageId, turnContext } = await insertCheckpointTurn(
    user.id,
    'file-checkpoints-test-'
  ));
});

afterEach(() => {
  removeFixtureDirSync({ role: 'revert-file-checkpoints', path: tempDir });
  removeFixtureDirSync({ role: 'revert-file-checkpoints', path: outsideDir });
});

function revert() {
  return revertMessageFileCheckpoints(getDb(), chat.id, messageId);
}

async function readText(path: string): Promise<string> {
  return await Bun.file(path).text();
}

describe('revertMessageFileCheckpoints', () => {
  it('reports nothing to revert for a message that touched no files', async () => {
    expect(await revert()).toEqual({ revertedFiles: 0, uncheckpointedSources: [] });
  });

  it('removes a created file', async () => {
    const path = join(tempDir, 'created.txt');
    await executeCreateFile({ path, content: 'hello\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(existsSync(path)).toBe(false);
  });

  it('restores the pre-turn content of an overwritten file', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('original\n');
  });

  it('restores a deleted file', async () => {
    const path = await writeAndReadFile(tempDir, 'gone.txt', 'keep me\n', turnContext(), 5000);
    await executeDeleteFile({ path }, turnContext());
    expect(existsSync(path)).toBe(false);

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('keep me\n');
  });

  it('moves a renamed file back', async () => {
    const from = await writeAndReadFile(
      tempDir,
      'a.ts',
      'export const a = 1;\n',
      turnContext(),
      5000
    );
    const to = join(tempDir, 'b.ts');
    await executeMoveFile({ from, to }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(existsSync(to)).toBe(false);
    expect(await readText(from)).toBe('export const a = 1;\n');
  });

  it('collapses repeated mutations of one file into a single revert', async () => {
    const path = await writeAndReadFile(tempDir, 'iterated.txt', 'v1\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'v2\n' }, turnContext());
    await executeWriteFile({ path, content: 'v3\n' }, turnContext());

    const summaries = await listChatFileCheckpointSummaries(getDb(), chat.id);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.fileCount).toBe(1);

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('v1\n');
  });

  it('restores content for a patch that moved and rewrote a file at once', async () => {
    const from = await writeAndReadFile(
      tempDir,
      'src/app.ts',
      'const value = 1;\n',
      turnContext(),
      5000
    );
    const to = join(tempDir, 'src/main.ts');
    await executeApplyPatch(
      {
        patch: [
          '*** Begin Patch',
          `*** Update File: ${from}`,
          `*** Move to: ${to}`,
          '@@',
          '-const value = 1;',
          '+const value = 2;',
          '*** End Patch',
        ].join('\n'),
      },
      turnContext()
    );
    expect(await readText(to)).toBe('const value = 2;\n');

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(existsSync(to)).toBe(false);
    expect(await readText(from)).toBe('const value = 1;\n');
  });

  it('reverts a file recreated at a path the same turn moved away from', async () => {
    const from = await writeAndReadFile(
      tempDir,
      'index.ts',
      'export * from "./impl";\n',
      turnContext(),
      5000
    );
    const to = join(tempDir, 'impl.ts');
    await executeMoveFile({ from, to }, turnContext());
    await executeCreateFile(
      { path: from, content: 'export const barrel = true;\n' },
      turnContext()
    );

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(existsSync(to)).toBe(false);
    expect(await readText(from)).toBe('export * from "./impl";\n');
  });

  it('reverts an edit of a file moved to a path the same turn had deleted', async () => {
    const target = await writeAndReadFile(
      tempDir,
      'target.txt',
      'old target\n',
      turnContext(),
      5000
    );
    const source = await writeAndReadFile(tempDir, 'source.txt', 'source\n', turnContext(), 5000);
    await executeDeleteFile({ path: target }, turnContext());
    await executeMoveFile({ from: source, to: target }, turnContext());
    await executeWriteFile({ path: target, content: 'edited\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 2, uncheckpointedSources: [] });
    expect(await readText(target)).toBe('old target\n');
    expect(await readText(source)).toBe('source\n');
  });

  it('reverts a chain of moves through the same intermediate path', async () => {
    const first = await writeAndReadFile(tempDir, 'one.txt', 'chained\n', turnContext(), 5000);
    const second = join(tempDir, 'two.txt');
    const third = join(tempDir, 'three.txt');
    await executeMoveFile({ from: first, to: second }, turnContext());
    await executeMoveFile({ from: second, to: third }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 2, uncheckpointedSources: [] });
    expect(existsSync(second)).toBe(false);
    expect(existsSync(third)).toBe(false);
    expect(await readText(first)).toBe('chained\n');
  });

  it('restores a file the turn moved below a directory of the same name', async () => {
    const notes = await writeAndReadFile(tempDir, 'notes', 'my notes\n', turnContext(), 5000);
    const aside = join(tempDir, 'notes.tmp');
    await executeMoveFile({ from: notes, to: aside }, turnContext());
    await executeCreateFile({ path: join(notes, 'index.md'), content: 'index\n' }, turnContext());
    await executeMoveFile({ from: aside, to: join(notes, 'old.md') }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 3, uncheckpointedSources: [] });
    expect(await readText(notes)).toBe('my notes\n');
    expect(readdirSync(tempDir)).toEqual(['notes']);
  });

  it('restores a file whose content was deleted where a directory now is', async () => {
    const source = await writeAndReadFile(tempDir, 'b', 'original\n', turnContext(), 5000);
    const target = join(tempDir, 'x');
    await executeMoveFile({ from: source, to: target }, turnContext());
    await executeReadFile({ path: target, maxLines: 10 }, turnContext());
    await executeDeleteFile({ path: target }, turnContext());
    await executeCreateFile({ path: join(target, 'deep'), content: 'deep\n' }, turnContext());
    await executeCreateFile({ path: source, content: 'new\n' }, turnContext());

    await revert();
    expect(await readText(source)).toBe('original\n');
    expect(readdirSync(tempDir)).toEqual(['b']);
  });

  it('restores a file that was a directory in between', async () => {
    const path = await writeAndReadFile(tempDir, 'a', 'original\n', turnContext(), 5000);
    const inside = join(path, 'inside');
    const moved = join(tempDir, 'moved');
    await executeDeleteFile({ path }, turnContext());
    await executeCreateFile({ path: inside, content: 'inside\n' }, turnContext());
    await executeMoveFile({ from: inside, to: moved }, turnContext());
    // The agent ran `rmdir a` in a shell command.
    rmdirSync(path);
    await executeCreateFile({ path, content: 'a file again\n' }, turnContext());

    await revert();
    expect(await readText(path)).toBe('original\n');
    expect(readdirSync(tempDir)).toEqual(['a']);
  });

  it('ignores a row whose tool threw before completing the mutation', async () => {
    const path = await writeAndReadFile(tempDir, 'edited.txt', 'alpha\n', turnContext(), 5000);
    await expect(
      executeEditFile({ path, oldString: 'nowhere', newString: 'x' }, turnContext())
    ).rejects.toThrow();

    // The failed edit left an open row; it must neither be reverted nor block
    // the file that actually changed.
    const other = join(tempDir, 'created.txt');
    await executeCreateFile({ path: other, content: 'ok\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('alpha\n');
    expect(existsSync(other)).toBe(false);
  });

  it('refuses to restore a stored blob that no longer matches its hash', async () => {
    const original = `original ${messageId}\n`;
    const path = await writeAndReadFile(tempDir, 'notes.md', original, turnContext(), 5000);
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());
    const blobKey = hashCheckpointBytes(new TextEncoder().encode(original));
    await Bun.write(
      join(getConfig().checkpoints.dir, blobKey.slice(0, 2), blobKey),
      original.slice(0, 5)
    );

    await expect(revert()).rejects.toThrow(`Cannot revert "${path}": its stored content`);
    expect(await readText(path)).toBe('rewritten\n');
  });

  it('refuses to revert a file changed on disk after the turn', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());
    await Bun.write(path, 'edited by the user\n');

    await expect(revert()).rejects.toBeInstanceOf(FileCheckpointConflictError);
    expect(await readText(path)).toBe('edited by the user\n');
  });

  it('leaves the message unrevertable a second time', async () => {
    const path = join(tempDir, 'created.txt');
    await executeCreateFile({ path, content: 'hello\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await revert()).toEqual({ revertedFiles: 0, uncheckpointedSources: [] });
    expect(await listChatFileCheckpointSummaries(getDb(), chat.id)).toEqual([]);
  });
});

/**
 * The user, or a formatter, saves a file between two of the turn's edits. The
 * revert still goes back to before the turn, says which files that concerns
 * first, and leaves a copy of what it removed in the checkpoint store.
 */
describe('a file somebody else changed between two edits of the turn', () => {
  async function pathsChangedByOthers(): Promise<readonly string[] | undefined> {
    const summaries = await listChatFileCheckpointSummaries(getDb(), chat.id);
    return summaries.find((summary) => summary.messageId === messageId)?.pathsChangedByOthers;
  }

  /** What the agent does after its edit was refused as stale. */
  async function readAndWrite(path: string, content: string): Promise<void> {
    await executeReadFile({ path, maxLines: 10 }, turnContext());
    await executeWriteFile({ path, content }, turnContext());
  }

  async function storedCopy(content: string): Promise<string> {
    const bytes = await readCheckpointBlob(hashCheckpointBytes(new TextEncoder().encode(content)));
    return bytes === null ? '(not stored)' : new TextDecoder().decode(bytes);
  }

  it('is named, reverted, and what was saved stays in the store', async () => {
    const saved = `first edit\nmy own paragraph ${messageId}\n`;
    const path = await writeAndReadFile(tempDir, 'todo.md', 'original\n', turnContext(), 5000);
    const other = await writeAndReadFile(tempDir, 'other.md', 'other\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'first edit\n' }, turnContext());
    await Bun.write(path, saved);
    await executeWriteFile({ path: other, content: 'edited once\n' }, turnContext());
    await readAndWrite(other, 'edited twice\n');
    await readAndWrite(path, `${saved}second edit\n`);
    await readAndWrite(path, `${saved}third edit\n`);

    expect(await pathsChangedByOthers()).toEqual([path]);
    expect(await revert()).toEqual({ revertedFiles: 2, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('original\n');
    expect(await readText(other)).toBe('other\n');
    expect(await storedCopy(saved)).toBe(saved);
  });

  it('is reverted when a formatter ran after every edit', async () => {
    const path = await writeAndReadFile(tempDir, 'index.ts', 'original\n', turnContext(), 5000);
    for (const step of [1, 2, 3]) {
      await readAndWrite(path, `edit ${step}`);
      if (step < 3) await Bun.write(path, `edit ${step};\n`);
    }

    expect(await pathsChangedByOthers()).toEqual([path]);
    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('original\n');
  });

  it('is named when the turn created, moved or deleted it', async () => {
    const created = join(tempDir, 'created.txt');
    const moved = join(tempDir, 'moved.txt');
    const source = await writeAndReadFile(tempDir, 'source.txt', 'source\n', turnContext(), 5000);
    await executeCreateFile({ path: created, content: 'created\n' }, turnContext());
    await executeMoveFile({ from: source, to: moved }, turnContext());
    await Bun.write(created, `saved in created ${messageId}\n`);
    await Bun.write(moved, `saved in moved ${messageId}\n`);
    await executeReadFile({ path: created, maxLines: 10 }, turnContext());
    await executeDeleteFile({ path: created }, turnContext());
    await readAndWrite(moved, 'overwritten\n');

    expect(await pathsChangedByOthers()).toEqual([created, moved]);
    await revert();
    expect(existsSync(created)).toBe(false);
    expect(existsSync(moved)).toBe(false);
    expect(await readText(source)).toBe('source\n');
    expect(await storedCopy(`saved in created ${messageId}\n`)).toContain('saved in created');
    expect(await storedCopy(`saved in moved ${messageId}\n`)).toContain('saved in moved');
  });

  it.each(['edited', 'moved'])(
    'does not block the revert when it stands where the turn moved a file away and was %s',
    async (change) => {
      const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
      await executeMoveFile({ from: path, to: join(tempDir, 'old.md') }, turnContext());
      await Bun.write(path, `a new file ${messageId}\n`);
      if (change === 'edited') await readAndWrite(path, 'edited\n');
      else await executeMoveFile({ from: path, to: join(tempDir, 'new.md') }, turnContext());

      expect(await pathsChangedByOthers()).toEqual([path]);
      await revert();
      expect(await readText(path)).toBe('original\n');
      expect(existsSync(join(tempDir, 'old.md'))).toBe(false);
      expect(existsSync(join(tempDir, 'new.md'))).toBe(false);
      expect(await storedCopy(`a new file ${messageId}\n`)).toContain('a new file');
    }
  );

  it('does not block the revert when it stands in a folder where the turn deleted a file', async () => {
    const path = await writeAndReadFile(tempDir, 'notes', 'original\n', turnContext(), 5000);
    await executeDeleteFile({ path }, turnContext());
    const inside = join(path, 'readme.md');
    await Bun.write(inside, `a new file ${messageId}\n`);
    await readAndWrite(inside, 'edited\n');

    expect(await pathsChangedByOthers()).toEqual([inside]);
    await revert();
    expect(await readText(path)).toBe('original\n');
    expect(await storedCopy(`a new file ${messageId}\n`)).toContain('a new file');
  });

  it('does not block the revert when it stands where the turn deleted a folder', async () => {
    const inside = await writeAndReadFile(
      tempDir,
      join('notes', 'readme.md'),
      'original\n',
      turnContext(),
      5000
    );
    await executeDeleteFile({ path: inside }, turnContext());
    const path = join(tempDir, 'notes');
    rmdirSync(path);
    await Bun.write(path, `a new file ${messageId}\n`);
    await readAndWrite(path, 'edited\n');

    expect(await pathsChangedByOthers()).toEqual([path]);
    await revert();
    expect(await readText(inside)).toBe('original\n');
    expect(await storedCopy(`a new file ${messageId}\n`)).toContain('a new file');
  });

  it('is not named when the revert puts back what was saved', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'first edit\n' }, turnContext());
    await Bun.write(path, 'original\n');
    await readAndWrite(path, 'second edit\n');

    expect(await pathsChangedByOthers()).toEqual([]);
    await revert();
    expect(await readText(path)).toBe('original\n');
  });

  it('is still refused when the save came after the last edit', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'first edit\n' }, turnContext());
    await Bun.write(path, 'saved in between\n');
    await readAndWrite(path, 'second edit\n');
    await Bun.write(path, 'saved at the end\n');

    await expect(revert()).rejects.toBeInstanceOf(FileCheckpointConflictError);
    expect(await readText(path)).toBe('saved at the end\n');
  });

  it('is reverted without a name when an older version recorded one row', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'first edit\n' }, turnContext());
    await Bun.write(path, 'second edit over a save\n');
    // Until now a second edit only updated the hash of the first row.
    await getDb()
      .updateTable('file_checkpoints')
      .set({ afterHash: hashCheckpointBytes(await Bun.file(path).bytes()) })
      .where('messageId', '=', messageId)
      .execute();

    expect(await pathsChangedByOthers()).toEqual([]);
    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('original\n');
  });
});

/** A retried tool call writes for its message again, after or during a revert. */
describe('a write for a message that was reverted', () => {
  it('can be reverted to what the user had in the file', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'from the turn\n' }, turnContext());
    await revert();

    await writeAndReadFile(tempDir, 'notes.md', 'my own work\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'from the retry\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('my own work\n');
  });

  it('stays revertable when it lands before the revert has marked its rows', async () => {
    const undone = join(tempDir, 'undone.txt');
    const rewritten = join(tempDir, 'rewritten.txt');
    const added = join(tempDir, 'added.txt');
    await executeCreateFile({ path: undone, content: 'turn\n' }, turnContext());
    await executeCreateFile({ path: rewritten, content: 'turn\n' }, turnContext());
    const undoneRows = await listActiveCheckpointsForMessage(getDb(), chat.id, messageId);

    await executeWriteFile({ path: rewritten, content: 'retry\n' }, turnContext());
    await executeCreateFile({ path: added, content: 'retry\n' }, turnContext());
    await markCheckpointsReverted(getDb(), undoneRows, Date.now());

    const active = await listActiveCheckpointsForMessage(getDb(), chat.id, messageId);
    expect(active.map(({ path }) => path)).toEqual([rewritten, added]);
  });
});

/**
 * Reverting restores files and then marks the rows. Nothing makes those two
 * writes one unit, so the bookkeeping half can fail on its own and leave a
 * message that is fully reverted on disk and still listed as revertable.
 * Retrying has to converge on that state instead of reporting the file as
 * changed by someone else.
 */
describe('revert retried after its bookkeeping write did not land', () => {
  /** Exactly what a failed markCheckpointsReverted leaves behind. */
  async function reopenRevertedRows(): Promise<void> {
    await getDb()
      .updateTable('file_checkpoints')
      .set({ revertedAt: null })
      .where('chatId', '=', chat.id)
      .execute();
  }

  async function revertTwice(): Promise<void> {
    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    await reopenRevertedRows();
    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
  }

  it('converges on a restored file', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());

    await revertTwice();
    expect(await readText(path)).toBe('original\n');
    expect(await listChatFileCheckpointSummaries(getDb(), chat.id)).toEqual([]);
  });

  it('converges on a removed file', async () => {
    const path = join(tempDir, 'created.txt');
    await executeCreateFile({ path, content: 'hello\n' }, turnContext());

    await revertTwice();
    expect(existsSync(path)).toBe(false);
  });

  it('converges on a file moved back', async () => {
    const from = await writeAndReadFile(
      tempDir,
      'a.ts',
      'export const a = 1;\n',
      turnContext(),
      5000
    );
    const to = join(tempDir, 'b.ts');
    await executeMoveFile({ from, to }, turnContext());

    await revertTwice();
    expect(existsSync(to)).toBe(false);
    expect(await readText(from)).toBe('export const a = 1;\n');
  });

  it('converges on a chain of moves through the same intermediate path', async () => {
    const first = await writeAndReadFile(tempDir, 'one.txt', 'chained\n', turnContext(), 5000);
    const second = join(tempDir, 'two.txt');
    const third = join(tempDir, 'three.txt');
    await executeMoveFile({ from: first, to: second }, turnContext());
    await executeMoveFile({ from: second, to: third }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 2, uncheckpointedSources: [] });
    await reopenRevertedRows();
    // Replaying the operations from here would move the restored file away
    // again; the retry has to recognise its own finished work instead.
    expect(await revert()).toEqual({ revertedFiles: 2, uncheckpointedSources: [] });
    expect(existsSync(second)).toBe(false);
    expect(existsSync(third)).toBe(false);
    expect(await readText(first)).toBe('chained\n');
  });

  it('converges on a file recreated at a path the same turn moved away from', async () => {
    const from = await writeAndReadFile(
      tempDir,
      'index.ts',
      'export * from "./impl";\n',
      turnContext(),
      5000
    );
    const to = join(tempDir, 'impl.ts');
    await executeMoveFile({ from, to }, turnContext());
    await executeCreateFile(
      { path: from, content: 'export const barrel = true;\n' },
      turnContext()
    );

    await revertTwice();
    expect(existsSync(to)).toBe(false);
    expect(await readText(from)).toBe('export * from "./impl";\n');
  });

  it('still refuses when the file was changed by someone else after the revert', async () => {
    const path = await writeAndReadFile(tempDir, 'notes.md', 'original\n', turnContext(), 5000);
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    await reopenRevertedRows();
    await Bun.write(path, 'edited by the user\n');

    await expect(revert()).rejects.toBeInstanceOf(FileCheckpointConflictError);
    expect(await readText(path)).toBe('edited by the user\n');
  });
});

/**
 * Restriction is evaluated at revert time, not capture time, so a turn that ran
 * unrestricted can be reverted after the setting is switched on. That is the
 * whole point of re-checking containment here.
 */
describe('revert containment against the chat workdir', () => {
  async function bindWorkdir(restricted: boolean): Promise<void> {
    await getDb()
      .updateTable('chats')
      .set({ workdir: tempDir, restrictToolsToWorkdir: restricted ? 1 : 0 })
      .where('id', '=', chat.id)
      .execute();
  }

  async function pointChatAt(environmentId: string): Promise<void> {
    await getDb().updateTable('chats').set({ environmentId }).where('id', '=', chat.id).execute();
  }

  async function checkpointOutsideWorkdir(): Promise<string> {
    const path = join(outsideDir, 'planted.txt');
    await executeCreateFile({ path, content: 'outside\n' }, turnContext());
    return path;
  }

  it('reverts a path outside the workdir when the chat is unrestricted', async () => {
    await bindWorkdir(false);
    const path = await checkpointOutsideWorkdir();

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a path outside the workdir when the chat is restricted', async () => {
    await bindWorkdir(true);
    const path = await checkpointOutsideWorkdir();

    await expect(revert()).rejects.toBeInstanceOf(PathAccessError);
    // The whole revert is refused, so the file the turn created still stands.
    expect(await readText(path)).toBe('outside\n');
  });

  it('still reverts paths inside the workdir when the chat is restricted', async () => {
    await bindWorkdir(true);
    const path = join(tempDir, 'inside.txt');
    await executeCreateFile({ path, content: 'inside\n' }, turnContext());

    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(existsSync(path)).toBe(false);
  });

  it('reverts on the environment that recorded the rows, not the one the chat moved to', async () => {
    const path = await writeAndReadFile(
      tempDir,
      'recorded-here.txt',
      'original\n',
      turnContext(),
      5000
    );
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());
    await pointChatAt('remote-box');

    // Paths and hashes describe the host the turn ran on. Following the chat's
    // new pointer would replay them somewhere they never applied.
    expect(await revert()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
    expect(await readText(path)).toBe('original\n');
  });

  it('refuses to replay another environment’s checkpoints on the chat’s current one', async () => {
    const path = await writeAndReadFile(
      tempDir,
      'recorded-elsewhere.txt',
      'original\n',
      turnContext(),
      5000
    );
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());
    await getDb()
      .updateTable('file_checkpoints')
      .set({ environmentId: 'remote-box' })
      .where('chatId', '=', chat.id)
      .execute();

    // 'remote-box' is not a row this user owns, so it cannot be reached — the
    // point is that the local file is left alone rather than restored by a
    // matching hash that belongs to a different host.
    await expect(revert()).rejects.toBeInstanceOf(RemoteError);
    expect(await readText(path)).toBe('rewritten\n');
  });
});

describe('checkpoint blob retention', () => {
  it('drops a deleted chat’s blobs once its manifest rows are gone', async () => {
    // Blobs are content-addressed and shared across chats, so this snapshot must
    // be unique to the chat under test for the GC to be observable.
    const path = await writeAndReadFile(
      tempDir,
      'notes.md',
      `retention ${fixtures.uuid()}\n`,
      turnContext(),
      5000
    );
    await executeWriteFile({ path, content: 'rewritten\n' }, turnContext());

    const row = await getDb()
      .selectFrom('file_checkpoints')
      .select('blobKey')
      .where('chatId', '=', chat.id)
      .executeTakeFirstOrThrow();
    const blobKey = row.blobKey ?? '';
    expect(checkpointBlobSize(blobKey)).toBeGreaterThan(0);

    await deleteChatUseCase({ chatId: chat.id, userId: chat.userId }, getDb());

    expect(checkpointBlobSize(blobKey)).toBe(0);
  });
});
