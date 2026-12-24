import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { gitTopic, type RealtimeInvalidateEvent } from '@mangostudio/shared/realtime';

import { getDb } from '../../../../src/db/database';
import { streamTextTurn } from '../../../../src/modules/generation/application/stream-text-turn';
import { resetGitRealtimeInvalidationsForTests } from '../../../../src/modules/git/application/git-realtime-service';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../../src/services/realtime/realtime-bus';
import { makeAgentProfile } from '../../../integration/routes/_respond-stream-helpers';
import { insertTestChat, insertTestUser, type UserFixture } from '../../../support/factories';
import {
  FakeAgentProvider,
  reply,
  toolCall,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';
import { useFixtureDirs } from '../../../support/remove-fixture-dir';

const RESOLVED_MODEL = {
  modelId: 'git-realtime-model',
  providerType: 'openai-compatible' as const,
  capabilities: { text: true, image: false, streaming: true, tools: true },
};

/** Creates three files in one round, then answers after the trailing debounce. */
function fileMutationProvider(): FakeAgentProvider {
  return new FakeAgentProvider(async function* (_request, round) {
    if (round === 1) {
      for (let index = 1; index <= 3; index += 1) {
        yield* toolCall(`create-${index}`, 'create_file', {
          path: `file-${index}.txt`,
          content: `content ${index}\n`,
        });
      }
      yield { type: 'turn_completed' };
      return;
    }

    // Keep the turn open beyond the trailing debounce so the file-change event
    // arrives before the broader completion refresh.
    await Bun.sleep(650);
    yield* reply('Created three files.');
  });
}

const installProvider = useProviderOverride();

let user: UserFixture;
let chatId: string;
let workdir: string;
let realtimeEvents: RealtimeInvalidateEvent[];

beforeEach(async () => {
  installProvider(fileMutationProvider());

  workdir = makeFixtureDir();
  user = await insertTestUser();
  chatId = (await insertTestChat(user.id, { workdir, restrictToolsToWorkdir: 1 })).id;

  realtimeEvents = [];
  const bus = createRealtimeBus();
  bus.subscribe(user.id, (event) => realtimeEvents.push(event));
  setRealtimeBusForTests(bus);
});

afterEach(() => {
  resetGitRealtimeInvalidationsForTests();
  setRealtimeBusForTests(undefined);
});

const makeFixtureDir = useFixtureDirs('git-realtime');

describe('Git realtime invalidation during generation', () => {
  it('coalesces a burst of file mutations and publishes a broader turn refresh', async () => {
    for await (const _event of streamTextTurn(
      {
        chatId,
        userId: user.id,
        prompt: 'Create three files.',
        resolvedModel: RESOLVED_MODEL,
        resolvedAgentProfile: makeAgentProfile({
          toolNames: ['create_file'],
          toolsEnabled: true,
          role: 'both',
        }),
      },
      getDb()
    )) {
      // Exhaust the stream so the tool loop and terminal invalidation complete.
    }

    expect(realtimeEvents.filter((event) => event.topic === gitTopic(chatId))).toEqual([
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: ['state', 'diffs'],
      },
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: ['state', 'diffs', 'history', 'github'],
      },
    ]);
    for (let index = 1; index <= 3; index += 1) {
      expect(await Bun.file(join(workdir, `file-${index}.txt`)).text()).toBe(`content ${index}\n`);
    }
  });
});
