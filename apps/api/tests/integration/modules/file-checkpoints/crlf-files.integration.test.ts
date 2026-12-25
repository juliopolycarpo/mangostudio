/**
 * The edit tools keep a CRLF file CRLF when the model sends plain line feeds,
 * and an undo gives the exact bytes back. These run the tools against the real
 * Local runtime and read the disk back.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import { revertMessageFileCheckpoints } from '../../../../src/modules/file-checkpoints/application/revert-message-checkpoints';
import { executeApplyPatch } from '../../../../src/services/tools/builtin/apply-patch';
import { executeEditFile } from '../../../../src/services/tools/builtin/edit-file';
import { executeReadFile } from '../../../../src/services/tools/builtin/read-file';
import { executeReplaceRange } from '../../../../src/services/tools/builtin/replace-range';
import { executeWriteFile } from '../../../../src/services/tools/builtin/write-file';
import type { ToolContext } from '../../../../src/services/tools/types';
import {
  type ChatFixture,
  insertTestChat,
  insertTestMessage,
  type UserFixture,
} from '../../../support/factories';
import { insertUserWithLocalRuntime } from '../../../support/fixtures/local-runtime-user';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const SOURCE = 'function a() {\r\n  return 1;\r\n}\r\n';

let workdir: string;
let path: string;
let chat: ChatFixture;
let messageId: string;
let user: UserFixture;

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), 'crlf-files-'));
  path = join(workdir, 'windows.js');
  chat = await insertTestChat(user.id);
  messageId = fixtures.uuid();
  await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
  await Bun.write(path, SOURCE);
  await executeReadFile({ path }, turn());
});

afterEach(() => {
  removeFixtureDirSync({ role: 'crlf-files', path: workdir });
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

describe('a file whose lines all end in CRLF', () => {
  it.each<[string, () => Promise<unknown>, string]>([
    [
      'edit_file',
      () =>
        executeEditFile(
          { path, oldString: 'a() {\n  return 1;', newString: 'a() {\n  log();\n  return 2;' },
          turn()
        ),
      'function a() {\r\n  log();\r\n  return 2;\r\n}\r\n',
    ],
    [
      'replace_range',
      () =>
        executeReplaceRange({ path, startLine: 2, endLine: 2, content: '  return 2;\n' }, turn()),
      'function a() {\r\n  return 2;\r\n}\r\n',
    ],
    [
      'apply_patch',
      () =>
        executeApplyPatch(
          {
            patch:
              '*** Begin Patch\n*** Update File: windows.js\n-  return 1;\n+  return 2;\n*** End Patch',
          },
          turn()
        ),
      'function a() {\r\n  return 2;\r\n}\r\n',
    ],
    // The whole content comes from the call, so its line endings do too.
    [
      'write_file',
      () => executeWriteFile({ path, content: 'function b() {}\n' }, turn()),
      'function b() {}\n',
    ],
  ])('gets the expected endings from %s and its bytes back from undo', async (_, run, expected) => {
    await run();
    expect(await Bun.file(path).text()).toBe(expected);

    await revertMessageFileCheckpoints(getDb(), chat.id, messageId);
    expect(await Bun.file(path).text()).toBe(SOURCE);
  });
});
