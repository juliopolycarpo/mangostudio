/**
 * Rule files on the main agent's text turns, asserted on the request the provider
 * receives. The provider is a named fake that mints a durable cursor, so the
 * second turn also shows whether the rules kept or dropped the continuation.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import type { ToolIntent } from '@mangostudio/shared/generation';
import type { PromptSettings, RuleFileSetting } from '@mangostudio/shared/prompt-rules';

import { getDb } from '../../../src/db/database';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { listByChatId } from '../../../src/modules/messages/infrastructure/message-repository';
import {
  createContinuationEnvelope,
  serializeContinuationEnvelope,
} from '../../../src/services/providers/core/continuation-envelope';
import type { AgentTurnRequest } from '../../../src/services/providers/types';
import { insertTestChat, type UserFixture } from '../../support/factories';
import { insertUserWithLocalRuntime } from '../../support/fixtures/local-runtime-user';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { SseRecorder } from '../../support/harness/sse-recorder';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';
import {
  buildRespondStreamRequest,
  mockProviderRegistry,
  resetStreamTestState,
} from './_respond-stream-helpers';

const RULE_TEXT = 'Answer in haiku.';

let user: UserFixture;
let chatId: string;
let rulesDir: string;
let rulePath: string;
let requests: AgentTurnRequest[];
let restoreAuth: (() => void) | null = null;
let app: ReturnType<typeof createAuthenticatedApiTestApp>['app'];

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

beforeEach(async () => {
  rulesDir = mkdtempSync(join(tmpdir(), 'mango-text-prompt-rules-'));
  rulePath = join(rulesDir, 'rules.md');
  writeFileSync(rulePath, RULE_TEXT, 'utf8');
  chatId = (await insertTestChat(user.id)).id;
  requests = [];
  await mockProviderRegistry(
    async function* recordingDurableProvider(request) {
      await Promise.resolve();
      requests.push(request);
      yield { type: 'assistant_text_delta', text: 'ok' };
      yield {
        type: 'turn_completed',
        providerState: serializeContinuationEnvelope(
          createContinuationEnvelope('openai', 'responses', request, `resp_${requests.length}`)
        ),
      };
    },
    { providerType: 'openai' }
  );
  const harness = createAuthenticatedApiTestApp(user, respondStreamRoutes);
  app = harness.app;
  restoreAuth = harness.restore;
});

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  resetStreamTestState();
  removeFixtureDirSync({ role: 'text-prompt-rules', path: rulesDir });
});

function settingsWith(rule: Partial<RuleFileSetting>): PromptSettings {
  return {
    ...DEFAULT_APP_SETTINGS.promptSettings,
    customRules: [
      {
        id: 'house-rules',
        label: 'House rules',
        path: rulePath,
        enabled: true,
        injectionRole: 'system',
        sendFrequency: 'every-turn',
        ...rule,
      },
    ],
  };
}

/** Sends one turn; returns what the provider received and what the client was streamed. */
async function runTurn(
  prompt: string,
  promptSettings: PromptSettings,
  toolIntent?: ToolIntent
): Promise<{ request: AgentTurnRequest; events: Array<Record<string, unknown>> }> {
  const response = await app.handle(
    buildRespondStreamRequest({ chatId, prompt, model: 'test-model', promptSettings, toolIntent })
  );
  const events = await new SseRecorder(response).finish();
  const request = requests.at(-1);
  if (!request) {
    throw new Error(`(provider): expected a request | received: ${JSON.stringify(events)}`);
  }
  return { request, events };
}

async function insertSummary(
  summarizedChatId: string,
  event: 'chat_compacted' | 'summary_handoff'
): Promise<void> {
  await getDb()
    .insertInto('messages')
    .values({
      id: `${event}-${summarizedChatId}`,
      chatId: summarizedChatId,
      role: 'ai',
      text: 'Summary',
      timestamp: Date.now(),
      isGenerating: 0,
      interactionMode: 'chat',
      parts: JSON.stringify([{ type: 'system_event', event }]),
    })
    .execute();
}

/** The cursor a request continues from, or null when it replays the history. */
function cursorOf(request: AgentTurnRequest): string | null {
  if (!request.providerState) return null;
  return (JSON.parse(request.providerState) as { cursor?: string }).cursor ?? null;
}

describe('rule files on text turns', () => {
  it('sends nothing of a disabled rule', async () => {
    const settings = settingsWith({ enabled: false });
    const { request } = await runTurn('One', settings);

    expect(request.systemPrompt ?? '').not.toContain(RULE_TEXT);
    expect(request.prompt).toBe('One');
  });

  // The setting keeps `first-turn`: a system prompt is not in the history.
  it('sends a first-turn system rule on both turns and keeps the cursor', async () => {
    const settings = settingsWith({ sendFrequency: 'first-turn' });
    const first = await runTurn('One', settings);
    const second = await runTurn('Two', settings);

    expect(first.request.systemPrompt).toContain(RULE_TEXT);
    expect(second.request.systemPrompt).toContain(RULE_TEXT);
    expect(cursorOf(second.request)).toBe('resp_1');
    expect(second.events.filter((event) => event.type === 'fallback_notice')).toEqual([]);
  });

  it('sends an every-turn system rule on both turns and keeps the cursor', async () => {
    const settings = settingsWith({ sendFrequency: 'every-turn' });
    const first = await runTurn('One', settings);
    const second = await runTurn('Two', settings);

    expect(first.request.systemPrompt).toContain(RULE_TEXT);
    expect(second.request.systemPrompt).toContain(RULE_TEXT);
    expect(cursorOf(second.request)).toBe('resp_1');
  });

  it('replays with the new text after an every-turn system rule file is edited', async () => {
    const settings = settingsWith({ sendFrequency: 'every-turn' });
    await runTurn('One', settings);
    writeFileSync(rulePath, 'Answer in prose.', 'utf8');
    const second = await runTurn('Two', settings);

    expect(second.request.systemPrompt).toContain('Answer in prose.');
    expect(cursorOf(second.request)).toBeNull();
    expect(second.request.history.map((turn) => turn.text)).toEqual(['One', 'ok']);
  });

  it('sends a first-turn user rule once, and replays it from history', async () => {
    const settings = settingsWith({ injectionRole: 'user', sendFrequency: 'first-turn' });
    const first = await runTurn('One', settings);
    const second = await runTurn('Two', settings);

    expect(first.request.prompt).toContain(RULE_TEXT);
    expect(first.request.prompt?.endsWith('\n\nOne')).toBe(true);
    expect(first.request.systemPrompt ?? '').not.toContain(RULE_TEXT);
    expect(second.request.prompt).toBe('Two');
    expect(second.request.history[0]?.text).toBe(first.request.prompt ?? '(no prompt sent)');
    expect(cursorOf(second.request)).toBe('resp_1');
  });

  it('sends an every-turn user rule with each prompt and stores no copy of it', async () => {
    const settings = settingsWith({ injectionRole: 'user', sendFrequency: 'every-turn' });
    await runTurn('One', settings);
    const second = await runTurn('Two', settings);

    expect(second.request.prompt).toContain(RULE_TEXT);
    expect(second.request.prompt?.endsWith('\n\nTwo')).toBe(true);
    expect(second.request.history[0]?.text).toBe('One');
    expect(cursorOf(second.request)).toBe('resp_1');
  });

  it('sends a first-turn user rule once when another chat was summarized later', async () => {
    const settings = settingsWith({ injectionRole: 'user', sendFrequency: 'first-turn' });
    await runTurn('One', settings);
    const otherChatId = (await insertTestChat(user.id)).id;
    await insertSummary(otherChatId, 'chat_compacted');
    await insertSummary(otherChatId, 'summary_handoff');
    const second = await runTurn('Two', settings);

    expect(second.request.prompt).toBe('Two');
  });

  it('sends a first-turn user rule again once a compaction dropped it from the history', async () => {
    const settings = settingsWith({ injectionRole: 'user', sendFrequency: 'first-turn' });
    await runTurn('One', settings);
    await insertSummary(chatId, 'chat_compacted');
    await Bun.sleep(2);
    const second = await runTurn('Two', settings);

    expect(second.request.prompt).toContain(RULE_TEXT);
  });

  it('keeps showing only what the user typed', async () => {
    await runTurn('One', settingsWith({ injectionRole: 'user', sendFrequency: 'first-turn' }));

    const { messages } = await listByChatId(chatId, {}, getDb());
    expect(messages.find((message) => message.role === 'user')?.text).toBe('One');
  });
});

describe('the Create images hint on text turns', () => {
  it('is sent only with the turn that asked for it and keeps the cursor around it', async () => {
    const settings = DEFAULT_APP_SETTINGS.promptSettings;
    const hint = 'The user explicitly clicked Create images for this turn.';
    await runTurn('One', settings);
    const hinted = await runTurn('Two', settings, 'image_generation_requested');
    const after = await runTurn('Three', settings);

    expect(hinted.request.systemPrompt).toContain(hint);
    expect(after.request.systemPrompt ?? '').not.toContain(hint);
    expect([cursorOf(hinted.request), cursorOf(after.request)]).toEqual(['resp_1', 'resp_2']);
    expect(
      [...hinted.events, ...after.events].filter((event) => event.type === 'fallback_notice')
    ).toEqual([]);
  });
});
