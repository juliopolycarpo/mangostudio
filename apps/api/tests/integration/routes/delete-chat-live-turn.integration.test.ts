/**
 * Deleting a chat whose MangoStudio turn is still running. The rows cascade
 * away with the chat, so nothing but the delete itself can stop the turn: the
 * cancel route answers 404 from then on.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../src/db/database';
import { deleteChatUseCase } from '../../../src/modules/chats/application/delete-chat';
import { findActiveTurnByChat } from '../../../src/modules/generation/application/active-turn-registry';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { insertTestChat } from '../../support/factories';
import { insertUserWithLocalRuntime } from '../../support/fixtures/local-runtime-user';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { SseRecorder } from '../../support/harness/sse-recorder';
import {
  buildRespondStreamRequest,
  mockProviderRegistry,
  resetStreamTestState,
} from './_respond-stream-helpers';

let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  resetStreamTestState();
});

describe('deleting a chat mid-turn', () => {
  it('aborts the running turn and lets its stream end', async () => {
    const user = await insertUserWithLocalRuntime();
    const chat = await insertTestChat(user.id);
    let providerSignal: AbortSignal | undefined;
    let endProviderStream: () => void = () => undefined;
    const providerStreamEnded = new Promise<void>((resolve) => {
      endProviderStream = resolve;
    });
    await mockProviderRegistry(async function* streamUntilStopped(request) {
      providerSignal = request.signal;
      request.signal?.addEventListener('abort', endProviderStream, { once: true });
      yield { type: 'assistant_text_delta', text: 'working' };
      await providerStreamEnded;
    });
    const { app, restore } = createAuthenticatedApiTestApp(user, respondStreamRoutes);
    restoreAuth = restore;
    const recorder = new SseRecorder(
      await app.handle(
        buildRespondStreamRequest({ chatId: chat.id, prompt: 'Go', model: 'test-model' })
      )
    );
    await recorder.readUntil((event) => event.type === 'text');

    await deleteChatUseCase({ chatId: chat.id, userId: user.id }, getDb());
    const abortedByDelete = providerSignal?.aborted;
    // Released here as well, so the old behaviour fails the assertion below
    // instead of holding the test until its timeout.
    endProviderStream();
    await recorder.finish();

    expect(abortedByDelete, 'expected the turn signal aborted by the delete').toBe(true);
    expect(findActiveTurnByChat(chat.id)).toBeUndefined();
  });
});
