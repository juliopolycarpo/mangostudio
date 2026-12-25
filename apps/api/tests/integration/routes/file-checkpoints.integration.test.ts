/**
 * Route-level contract for checkpoint revert. The replay mechanics live in
 * `modules/file-checkpoints/revert-file-checkpoints.integration.test.ts`; this
 * file pins the status codes the response schema advertises.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { fixtures } from '@mangostudio/shared/test-utils';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { fileCheckpointRoutes } from '../../../src/modules/file-checkpoints/http/file-checkpoint-routes';
import { executeCreateFile } from '../../../src/services/tools/builtin/create-file';
import { executeMoveFile } from '../../../src/services/tools/builtin/move-file';
import type { ToolContext } from '../../../src/services/tools/types';
import {
  type ChatFixture,
  insertTestChat,
  insertTestMessage,
  insertTestUser,
  type UserFixture,
} from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

let user: UserFixture;
let chat: ChatFixture;
let messageId: string;
let workdir: string;
let outsideDir: string;
let restoreAuth: (() => void) | null = null;

beforeEach(async () => {
  // A fresh directory per case is what isolates read freshness: the runtime
  // keys it by chat and path and keeps it as long as its process lives.
  workdir = mkdtempSync(join(tmpdir(), 'checkpoint-routes-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'checkpoint-routes-outside-'));
  user = await insertTestUser();
  chat = await insertTestChat(user.id);
  messageId = fixtures.uuid();

  await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
});

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  removeFixtureDirSync({ role: 'file-checkpoints', path: workdir });
  removeFixtureDirSync({ role: 'file-checkpoints', path: outsideDir });
});

function turnContext(): ToolContext {
  return {
    userId: chat.userId,
    chatId: chat.id,
    assistantMessageId: messageId,
    db: getDb(),
    workdir,
    parameters: {},
  };
}

function revert() {
  const { app, restore } = createAuthenticatedApiTestApp(user, fileCheckpointRoutes);
  restoreAuth = restore;
  return app.handle(
    new Request(`http://localhost/chats/${chat.id}/checkpoints/${messageId}/revert`, {
      method: 'POST',
    })
  );
}

describe('POST /chats/:id/checkpoints/:messageId/revert', () => {
  it('returns 403 when a checkpoint path escapes a restricted workdir', async () => {
    await executeCreateFile(
      { path: join(outsideDir, 'planted.txt'), content: 'outside\n' },
      turnContext()
    );
    await getDb()
      .updateTable('chats')
      .set({ workdir, restrictToolsToWorkdir: 1 })
      .where('id', '=', chat.id)
      .execute();

    const response = await revert();

    expect(response.status).toBe(403);
    const body = (await response.json()) as unknown;
    expect(Value.Check(ApiErrorResponseSchema, body)).toBe(true);
    expect(body).toMatchObject({ code: ERROR_CODES.PERMISSION_DENIED });
  });

  it('returns 409 and names a file that stands where the revert needs a folder', async () => {
    const moved = join(workdir, 'x.md');
    const folder = join(workdir, 'notes');
    await Bun.write(join(folder, 'x.md'), 'moved\n');
    await executeMoveFile({ from: join(folder, 'x.md'), to: moved }, turnContext());
    await executeCreateFile({ path: join(workdir, 'z.md'), content: 'created\n' }, turnContext());
    rmdirSync(folder);
    writeFileSync(folder, 'not part of the turn\n');

    const response = await revert();

    expect(response.status).toBe(409);
    const body = (await response.json()) as unknown;
    expect(Value.Check(ApiErrorResponseSchema, body)).toBe(true);
    expect(body).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      details: { path: folder, reason: 'in-the-way' },
    });
    expect(readdirSync(workdir).sort()).toEqual(['notes', 'x.md', 'z.md']);
    expect(readFileSync(moved, 'utf8')).toBe('moved\n');
  });

  it('returns 409 and names a file that changed after the turn', async () => {
    const path = join(workdir, 'z.md');
    await executeCreateFile({ path, content: 'created\n' }, turnContext());
    writeFileSync(path, 'edited later\n');

    const response = await revert();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      details: { path, reason: 'changed' },
    });
  });

  it('returns 409 and does not blame the disk when the stored copy is gone', async () => {
    const [path, movedTo] = [join(workdir, 'a.md'), join(workdir, 'b.md')];
    writeFileSync(path, 'moved\n');
    await executeMoveFile({ from: path, to: movedTo }, turnContext());
    await getDb()
      .updateTable('file_checkpoints')
      .set({ blobKey: '0'.repeat(64) })
      .where('messageId', '=', messageId)
      .execute();

    const response = await revert();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      details: { path, reason: 'no-copy' },
    });
    expect(readdirSync(workdir)).toEqual(['b.md']);
  });

  it('returns 200 for the same checkpoint when the chat is unrestricted', async () => {
    await executeCreateFile(
      { path: join(outsideDir, 'planted.txt'), content: 'outside\n' },
      turnContext()
    );
    await getDb()
      .updateTable('chats')
      .set({ workdir, restrictToolsToWorkdir: 0 })
      .where('id', '=', chat.id)
      .execute();

    const response = await revert();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revertedFiles: 1, uncheckpointedSources: [] });
  });
});
