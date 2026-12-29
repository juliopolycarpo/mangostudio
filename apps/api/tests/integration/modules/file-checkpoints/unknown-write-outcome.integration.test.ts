/**
 * A file tool whose outcome the hub does not know.
 *
 * The runtime changes files first and the hub stores their old contents after.
 * When the hub dies or loses the runtime in between, the undo must say that it
 * is not complete and name the files, and must not say so for a call the
 * runtime refused.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import { listChatFileCheckpointSummaries } from '../../../../src/modules/file-checkpoints/application/list-chat-checkpoints';
import { revertMessageFileCheckpoints } from '../../../../src/modules/file-checkpoints/application/revert-message-checkpoints';
import { executeStandardToolCallsWithProgress } from '../../../../src/modules/generation/application/standard-tool-execution';
import { reconcileStaleTurns } from '../../../../src/modules/generation/application/turn-recovery';
import { insertMessage } from '../../../../src/modules/messages/infrastructure/message-repository';
import { registerTools } from '../../../../src/services/tools/register-tools';
import { type ChatFixture, insertTestChat, type UserFixture } from '../../../support/factories';
import {
  type InterruptedRuntimeWrite,
  interruptRuntimeWrite,
} from '../../../support/fixtures/interrupted-runtime-write';
import { insertUserWithLocalRuntime } from '../../../support/fixtures/local-runtime-user';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

let tempDir: string;
let chat: ChatFixture;
let messageId: string;
let user: UserFixture;
let fault: InterruptedRuntimeWrite | undefined;
let running: Promise<void> | undefined;

registerTools();

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'unknown-write-outcome-'));
  chat = await insertTestChat(user.id);
  messageId = fixtures.uuid();
  await insertMessage(
    {
      id: messageId,
      chatId: chat.id,
      role: 'ai',
      text: '',
      timestamp: Date.now(),
      isGenerating: true,
      interactionMode: 'agent',
      // A call that began, stored before its arguments were.
      parts: JSON.stringify([
        {
          type: 'tool_call',
          toolCallId: 'call-patch',
          name: 'apply_patch',
          args: {},
          execution: {
            status: 'running',
            source: 'builtin',
            queuedAt: Date.now(),
            startedAt: Date.now(),
          },
        },
      ]),
    },
    getDb()
  );
});

afterEach(async () => {
  fault?.release();
  await running;
  fault?.restore();
  fault = undefined;
  running = undefined;
  removeFixtureDirSync({ role: 'unknown-write-outcome', path: tempDir });
});

type ToolCall = [string, { name: string; argsStr: string }];

async function runTool(call: ToolCall): Promise<void> {
  for await (const _item of executeStandardToolCallsWithProgress([call], {
    userId: chat.userId,
    chatId: chat.id,
    environmentId: LOCAL_ENVIRONMENT_ID,
    assistantMessageId: messageId,
    workdir: tempDir,
    db: getDb(),
    settingsByToolName: new Map(),
    allowedToolNames: new Set(['apply_patch', 'write_file']),
  })) {
    // Drained for its effects.
  }
}

function addFilesCall(paths: readonly string[]): ToolCall {
  const files = paths.map((path) => `*** Add File: ${path}\n+patched\n`).join('');
  return [
    'call-patch',
    {
      name: 'apply_patch',
      argsStr: JSON.stringify({ patch: `*** Begin Patch\n${files}*** End Patch` }),
    },
  ];
}

function writeFileCall(path: string, content: string): ToolCall {
  return ['call-write', { name: 'write_file', argsStr: JSON.stringify({ path, content }) }];
}

function preview() {
  return listChatFileCheckpointSummaries(getDb(), chat.id);
}

function undo() {
  return revertMessageFileCheckpoints(getDb(), chat.id, messageId);
}

describe('undo after a file write without a known outcome', () => {
  it('names the files of a patch the hub died in, after the turn is sealed', async () => {
    const first = join(tempDir, 'first.txt');
    const patched = [join(tempDir, 'a.txt'), join(tempDir, 'b.txt')];
    await runTool(writeFileCall(first, 'first\n'));
    fault = await interruptRuntimeWrite(user.id, 'applyPatch', 'hub-died');
    running = runTool(addFilesCall(patched));
    await fault.written;

    expect(
      await reconcileStaleTurns({ chatId: chat.id, reasonCode: 'server_restart' }, getDb())
    ).toBe(1);

    const [summary] = await preview();
    expect(summary).toMatchObject({
      messageId,
      fileCount: 1,
      uncheckpointedSources: ['file'],
      unrecordedPaths: patched,
    });
    expect(await undo()).toEqual({
      revertedFiles: 1,
      uncheckpointedSources: ['file'],
      unrecordedPaths: patched,
    });
    expect(existsSync(first)).toBe(false);
    expect(patched.map((path) => readFileSync(path, 'utf8'))).toEqual(['patched\n', 'patched\n']);
  });

  it('lists a message whose only write lost the runtime', async () => {
    const path = join(tempDir, 'lost.txt');
    fault = await interruptRuntimeWrite(user.id, 'writeFile', 'connection-lost');

    await runTool(writeFileCall(path, 'written\n'));

    expect(await preview()).toEqual([
      expect.objectContaining({
        messageId,
        fileCount: 0,
        ops: [],
        uncheckpointedSources: ['file'],
        unrecordedPaths: [path],
      }),
    ]);
    expect(await undo()).toEqual({
      revertedFiles: 0,
      uncheckpointedSources: ['file'],
      unrecordedPaths: [path],
    });
    expect(readFileSync(path, 'utf8')).toBe('written\n');
  });

  it('does not mark a call the runtime refused', async () => {
    const unread = join(tempDir, 'unread.txt');
    writeFileSync(unread, 'mine\n');

    await runTool(writeFileCall(unread, 'theirs\n'));
    await runTool(addFilesCall([unread]));

    expect(readFileSync(unread, 'utf8')).toBe('mine\n');
    expect(await preview()).toEqual([]);
    expect(await undo()).toEqual({ revertedFiles: 0, uncheckpointedSources: [] });
  });

  it('leaves nothing on record for a write whose outcome is known', async () => {
    await runTool(writeFileCall(join(tempDir, 'known.txt'), 'known\n'));

    const [summary] = await preview();
    expect(summary).toMatchObject({ fileCount: 1, uncheckpointedSources: [] });
    expect(summary).not.toHaveProperty('unrecordedPaths');
  });
});
