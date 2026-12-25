/**
 * Preload for a real hub whose model provider answers at the test's pace.
 * `POST /__seed` signs a fixture user in, creates a chat and registers the
 * provider, which writes one word every 100 ms and ends after `words` words.
 */

import type { AnyElysia } from 'elysia';

import { app } from '../../../src/app';
import { getAuth } from '../../../src/auth';
import { registerProvider } from '../../../src/services/providers/core/provider-registry';
import type { AgentEvent } from '../../../src/services/providers/types';
import { RuntimeConnectionManager } from '../../../src/services/runtime-client/runtime-connection-manager';
import { fixtureBrowserSession } from '../browser-session-fixture';
import { insertTestChat, insertTestConnector, insertTestUser } from '../factories';
import { fakeGetSession } from '../harness/fake-get-session';
import { FakeAgentProvider } from '../providers/fake-agent-provider';

export const SLOW_REPLY_MODEL = 'slow-reply-model';
const WORD_INTERVAL_MS = 100;

async function* slowReply(words: number, signal: AbortSignal | undefined) {
  for (let word = 1; word <= words; word += 1) {
    if (signal?.aborted) {
      console.warn(`shutdown-fixture:reply-aborted:${String(signal.reason)}`);
      throw new Error('The fixture provider call was aborted.');
    }
    yield { type: 'assistant_text_delta', text: `w${word} ` } satisfies AgentEvent;
    await Bun.sleep(WORD_INTERVAL_MS);
  }
  yield { type: 'turn_completed' } satisfies AgentEvent;
}

// Avoid carrying the full product route type into this fixture extension.
const fixtureApp: AnyElysia = app;
fixtureApp.post('/__seed', async ({ request }: { request: Request }) => {
  const words = Number(new URL(request.url).searchParams.get('words'));
  const user = await insertTestUser();
  await insertTestConnector(user.id, { enabledModels: [SLOW_REPLY_MODEL] });
  const chat = await insertTestChat(user.id);
  registerProvider(new FakeAgentProvider((turn) => slowReply(words, turn.signal)));
  const session = { user, session: fixtureBrowserSession(user.id) };
  Object.assign(getAuth().api, { getSession: fakeGetSession(session) });
  return { chatId: chat.id };
});

const shutdownRuntime = RuntimeConnectionManager.prototype.shutdown;
RuntimeConnectionManager.prototype.shutdown = async function () {
  console.warn('shutdown-fixture:runtime-closing');
  await shutdownRuntime.call(this);
};
