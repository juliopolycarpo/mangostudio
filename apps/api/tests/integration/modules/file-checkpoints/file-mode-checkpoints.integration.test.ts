/**
 * An undo gives a file back with the permissions it had: a script stays
 * executable and a private file stays private. These run the file tools against
 * the real Local runtime and read the disk back.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, chownSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import { revertMessageFileCheckpoints } from '../../../../src/modules/file-checkpoints/application/revert-message-checkpoints';
import { executeDeleteFile } from '../../../../src/services/tools/builtin/delete-file';
import { executeEditFile } from '../../../../src/services/tools/builtin/edit-file';
import { executeMoveFile } from '../../../../src/services/tools/builtin/move-file';
import { executeReadFile } from '../../../../src/services/tools/builtin/read-file';
import { executeWriteFile } from '../../../../src/services/tools/builtin/write-file';
import type { ToolContext } from '../../../../src/services/tools/types';
import {
  type ChatFixture,
  insertTestChat,
  insertTestMessage,
  type UserFixture,
} from '../../../support/factories';
import { insertUserWithLocalRuntime } from '../../../support/fixtures/local-runtime-user';
import { anotherOwnGroup } from '../../../support/recorded-file-access';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

let workdir: string;
let chat: ChatFixture;
let messageId: string;
let user: UserFixture;

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), 'file-mode-checkpoints-'));
  chat = await insertTestChat(user.id);
  messageId = fixtures.uuid();
  await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
});

afterEach(() => {
  removeFixtureDirSync({ role: 'file-mode-checkpoints', path: workdir });
});

function turn(): ToolContext {
  return {
    userId: chat.userId,
    chatId: chat.id,
    assistantMessageId: messageId,
    db: getDb(),
    workdir,
    parameters: {},
  };
}

async function fileWithMode(name: string, mode: number, bytes = 'before\n'): Promise<string> {
  const path = join(workdir, name);
  writeFileSync(path, bytes);
  chmodSync(path, mode);
  await executeReadFile({ path }, turn());
  return path;
}

function expectMode(path: string, expected: number): void {
  const received = statSync(path).mode & 0o7777;
  expect(
    received,
    `(${path}): expected mode ${expected.toString(8)} | received: ${received.toString(8)}`
  ).toBe(expected);
}

async function beforeModes(): Promise<(number | null)[]> {
  const rows = await getDb()
    .selectFrom('file_checkpoints')
    .select('beforeMode')
    .where('chatId', '=', chat.id)
    .orderBy('id', 'asc')
    .execute();
  return rows.map((row) => row.beforeMode);
}

describe.skipIf(process.platform === 'win32')('undoing a turn', () => {
  it.each([
    ['deploy.sh', 0o755],
    ['secret.env', 0o600],
  ])('gives the deleted %s its permissions back', async (name, mode) => {
    const path = await fileWithMode(name, mode);
    await executeDeleteFile({ path }, turn());

    await revertMessageFileCheckpoints(getDb(), chat.id, messageId);

    expect(await Bun.file(path).text()).toBe('before\n');
    expectMode(path, mode);
  });

  it('keeps a private file private when the turn deleted and wrote it again', async () => {
    const path = await fileWithMode('secret.env', 0o600);
    await executeDeleteFile({ path }, turn());
    await executeWriteFile({ path, content: 'replaced\n' }, turn());

    await revertMessageFileCheckpoints(getDb(), chat.id, messageId);

    expect(await Bun.file(path).text()).toBe('before\n');
    expectMode(path, 0o600);
  });

  it('restores a file that was edited, moved and then deleted', async () => {
    const path = await fileWithMode('run.sh', 0o750);
    const moved = join(workdir, 'moved.sh');
    await executeEditFile({ path, oldString: 'before', newString: 'after' }, turn());
    await executeMoveFile({ from: path, to: moved }, turn());
    await executeDeleteFile({ path: moved }, turn());
    expect(await beforeModes()).toEqual([0o750, 0o750, 0o750]);

    await revertMessageFileCheckpoints(getDb(), chat.id, messageId);

    expect(await Bun.file(path).text()).toBe('before\n');
    expectMode(path, 0o750);
  });

  it('records the permissions of a file too large to capture inline', async () => {
    const path = await fileWithMode('large.bin', 0o700, 'small\n');
    writeFileSync(path, 'x'.repeat(2 * 1024 * 1024));
    const moved = join(workdir, 'moved.bin');
    await executeMoveFile({ from: path, to: moved }, turn());
    expect(await beforeModes()).toEqual([0o700]);

    await revertMessageFileCheckpoints(getDb(), chat.id, messageId);

    expectMode(path, 0o700);
  });

  const group = anotherOwnGroup();
  it.skipIf(group === undefined)('keeps the group of an edited and a deleted file', async () => {
    const paths = [
      await fileWithMode('edited.html', 0o640),
      await fileWithMode('deleted.html', 0o640),
    ] as const;
    for (const path of paths) chownSync(path, -1, group ?? -1);
    const groups = () => paths.map((path) => statSync(path).gid);
    await executeEditFile({ path: paths[0], oldString: 'before', newString: 'after' }, turn());
    expect(statSync(paths[0]).gid, 'the group after the edit').toBe(group ?? -1);
    await executeDeleteFile({ path: paths[1] }, turn());

    await revertMessageFileCheckpoints(getDb(), chat.id, messageId);

    expect(groups()).toEqual([group ?? -1, group ?? -1]);
    for (const path of paths) expectMode(path, 0o640);
  });

  it('still undoes a deletion whose checkpoint has no permissions', async () => {
    const path = await fileWithMode('deploy.sh', 0o755);
    await executeDeleteFile({ path }, turn());
    await getDb()
      .updateTable('file_checkpoints')
      .set({ beforeMode: null })
      .where('chatId', '=', chat.id)
      .execute();

    const { revertedFiles } = await revertMessageFileCheckpoints(getDb(), chat.id, messageId);

    expect(revertedFiles).toBe(1);
    expect(await Bun.file(path).text()).toBe('before\n');
  });
});
